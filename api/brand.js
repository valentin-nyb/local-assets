import './_report.js';   // errors go to Rollbar
import { videoQuality } from './_video-quality.js';
import { pausedBy, sendPaused } from './_suspend.js';
import { blist as list, bdel as del, bcopy as copy, bput as put, privateBrand, readUrl, brandBytes } from './_brandstore.js';
import crypto from 'crypto';
import { redisClient } from './_redis.js';
import { handleUpload } from '@vercel/blob/client';
import { findVenuesByEmail, platformAdmins, getWebSessionAuth, MEMBERS_KEY, refreshRegistry, markVenuesChanged, getVenuesConfig, accountLogins, venueChoicesTyped } from './_venues.js';
import { Resend } from 'resend';
import { accessInviteEmail, linkRequestEmail, mailFrom } from './_emails.js';
import { cleanWatermark, readWatermark, watermarkKey, resolveWatermark } from './_watermark.js';
import { renderWatermarkPng, VERTICAL, HORIZONTAL } from './_watermark-render.js';
import { ownerLimit, accountTypeOf, readAssignments, readPlans, planForType, OFFERED } from './_billing.js';
import { playbackPolicy } from './_signing.js';
import { notify, notesKey, notesReadKey, forgetFolder } from './_links.js';
import { homeOf, homesOf, worksWith, personSlug } from './_kits.js';
import { linkSet, linkDel, linksOf as linksOfAcct, linksTo } from './_linked.js';
import { linkedOrgNames, propagateRename, renameArtistMember } from './_names.js';
import { checkOrphan, clearOrphan, adoptKit, moveKitFiles, rewriteKitRefs } from './_orphans.js';

// Brand kit: logos, guidelines, fonts and other brand files for a venue and its artists.
// Files live in Vercel Blob under brand/<venueSlug>/<owner>/<category>/<file>, where
// <owner> is "venue", "venue-<slug>", "artist-<slug>" or "label-<slug>" (a record label linked to an artist). The browser uploads straight to Blob
// (large PDFs and font packs exceed the 4.5 MB function body limit); this route
// only hands out upload tokens for the signed-in venue's own folder.

// "posts" are Instagram posts: several images kept together as one, under posts/<post id>/<image>
// "videos": short videos (promos, teasers); each gets a copy with the watermark burned in (Mux, MP4)
// "animations": moving logos for the watermark (a GIF, or a transparent video turned into one)
const CATEGORIES = ['logos', 'animations', 'covers', 'artwork', 'posts', 'photos', 'videos', 'guidelines', 'fonts', 'looks', 'other'];
const videoWmKey = slug => `brand_video_wm:${slug}`;   // pathname → { assetId, pid, ready }
const POST_ID = /^[a-z0-9]{6,24}$/;
const newPostId = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
const MAX_BYTES  = 200 * 1024 * 1024;
// "venue" is the account itself; artist-<slug> and venue-<slug> are artists and venues it works with
const OWNER      = /^(venue|(?:artist|venue|label)-[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const ALLOWED_TYPES = [
  'image/png', 'image/jpeg', 'image/svg+xml', 'image/webp', 'image/gif',
  'image/vnd.adobe.photoshop', 'application/pdf', 'application/zip', 'application/x-zip-compressed',
  'application/postscript', 'application/illustrator',
  'font/ttf', 'font/otf', 'font/woff', 'font/woff2', 'application/font-woff',
  'application/x-font-ttf', 'application/x-font-otf', 'application/vnd.ms-opentype',
  'text/plain', 'application/octet-stream',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v',
];

const prefixFor = slug => `brand/${slug}/`;
// What kind of organisation the account is; only changes the label of its own brand kit.
const ORG_TYPES = ['venue', 'artist', 'label', 'management'];

async function withRedis(fn) {
  const redis = redisClient();
  await redis.connect();
  try { return await fn(redis); } finally { await redis.quit().catch(() => {}); }
}

function parsePath(pathname, slug) {
  const rest = pathname.slice(prefixFor(slug).length).split('/');
  if (rest.length < 3 || !OWNER.test(rest[0]) || !CATEGORIES.includes(rest[1])) return null;
  // An Instagram post's image: posts/<post id>/<image>
  const post = rest[1] === 'posts' ? rest[2] : null;
  if (rest[1] === 'posts' && (rest.length !== 4 || !POST_ID.test(post))) return null;
  const file = rest.slice(post ? 3 : 2).join('/');
  // addRandomSuffix turns "logo.png" into "logo-AbC123xyz.png"; show the original name
  const name = file.replace(/-[A-Za-z0-9]{20,40}(\.[^.]+)$/, '$1');
  return post ? { owner: rest[0], category: rest[1], post, name } : { owner: rest[0], category: rest[1], name };
}

// A new artist, record label or venue counts against what the account's type and plan allow: why not, or null
async function planRefuses(r, slug, owner) {
  const kind = owner.split('-')[0], { taken, limits } = await ownerPlaces(r, slug);
  if (taken[kind].includes(owner)) return null;
  const type = await accountTypeOf(r, slug), limit = limits[kind];
  if (taken[kind].length < limit) return null;
  const what = { artist: 'artists', label: 'record labels', venue: 'venues' }[kind];
  return limit === 0
    ? (type === 'artist' && kind === 'artist' ? 'An artist account is for one artist: you. To manage several artists, use a record label or venue account.' : `This kind of account doesn't add other ${what}.`)
    : `Your plan includes up to ${limit} ${what}. Move to a bigger plan in Billing to add more.`;
}
// The places an account's plan has for artists and record labels, and which are taken: each one in its Brand Kit
// (invited, signed up or added without an invite) and each invite still waiting to be accepted
async function ownerPlaces(r, slug) {
  const [names, sent, type, assign] = await Promise.all([r.hGetAll(`brand_owner_names:${slug}`), r.hVals(`la_link_sent:${slug}`), accountTypeOf(r, slug), readAssignments(r, slug)]);
  const owners = new Set(Object.keys(names || {}));
  for (const v of sent || []) { try { owners.add(JSON.parse(v).owner); } catch {} }
  const plan = assign.venue?.plan || '', of = kind => [...owners].filter(k => k.startsWith(kind + '-'));
  // The local / assets account itself has no plan to fill: as many artists, labels and venues as it likes (asking it
  // to upgrade went to the client-only plan change, and failed with "Unknown action")
  const own = slug === (process.env.BILLING_ADMIN_VENUE || 'local-assets-admin') || /^local\s*[\/-]?\s*assets\b/i.test(String(getVenuesConfig()[slug]?.name || '').trim());
  const lim = kind => own ? Infinity : ownerLimit(type, plan, kind);
  return { taken: { artist: of('artist'), label: of('label'), venue: of('venue') }, limits: { artist: lim('artist'), label: lim('label'), venue: lim('venue') }, type, plan };
}
const cancelledKey = slug => `brand_cancelled:${slug}`;
const addedKey = slug => `brand_added_at:${slug}`;   // when each artist or label was added (newest first in Invites)   // artists and labels whose invite was cancelled (their files kept)
// Gives (or takes back) one email access to an account as one of its artists or record labels; the emails with it
async function grantMember(r, slug, owner, name, email, give) {
  const acc = JSON.parse(await r.hGet(`artist_access:${slug}`, owner) || '[]').filter(e => e !== email);
  const mem = JSON.parse(await r.hGet(MEMBERS_KEY, email) || '[]').filter(m => !(m.slug === slug && m.owner === owner));
  if (give) { acc.push(email); mem.push({ slug, owner, name }); await clearOrphan(r, email).catch(() => {}); }
  acc.length ? await r.hSet(`artist_access:${slug}`, owner, JSON.stringify(acc)) : await r.hDel(`artist_access:${slug}`, owner);
  mem.length ? await r.hSet(MEMBERS_KEY, email, JSON.stringify(mem)) : await r.hDel(MEMBERS_KEY, email);
  await markVenuesChanged(r);   // every running copy: access given or taken back counts in seconds
  return acc;
}
// @username → whose it is: an account (its slug) or one person ("person:<email>"); every one is unique.
// account → its @username; email → that person's own (for someone who signed up an account: the account's)
const USERNAMES = 'la_usernames', USERNAME_OF = 'la_username_of', USERNAME_OF_EMAIL = 'la_username_of_email';
const personOf = email => 'person:' + String(email || '').toLowerCase();

// The account's own login whose @username (and kit) is still a person's: brought into the account, once
async function adoptOwner(r, slug) {
  // Moved in before, with files left behind (a copy that failed): those now
  for (const { email } of accountLogins(slug, getVenuesConfig()[slug]).filter(l => !l.added))
    if ((await r.hGet(ADOPTED, email)) === slug) {
      const n = await moveKitFiles(email, slug);
      if (n) console.log('[brand] adopt: moved', n, 'files left behind into', slug);
      if (n || !(await r.hGet('la_adopted_refs', email))) await rewriteKitRefs(r, email, slug);
    }
  if (await r.hGet(USERNAME_OF, slug)) return;
  const type = (await r.get(`brand_org_type:${slug}`)) || getVenuesConfig()[slug]?.type;
  if (type !== 'artist' && type !== 'label') return;
  for (const { email } of accountLogins(slug, getVenuesConfig()[slug]).filter(l => !l.added)) {
    const handle = await r.hGet(USERNAME_OF_EMAIL, email);
    if (!handle || (await r.hGet(USERNAMES, handle)) !== personOf(email) || await r.hGet(ADOPTED, email)) continue;
    await adoptKit(r, email, slug);
    return;
  }
}

// The venues and record labels an artist account works with: every account that linked it (or its login) into an
// artist folder, and every one that gave its login access. Names and kinds from each one's Brand Kit.
async function connectedOf(slug, email) {
  const me = new Set([slug, personOf(email)]), accounts = new Set();
  for (const m of (await venueChoicesTyped(email)).filter(v => v.invited)) accounts.add(m.slug);
  return withRedis(async r => {
    for (const [k] of await linksTo(r, [...me])) accounts.add(k.split('|')[0]);
    accounts.delete(slug);
    const list = [...accounts], cfg = getVenuesConfig();
    if (!list.length) return { venues: [], labels: [], accounts: [] };
    const [types, names, photos] = await Promise.all([r.mGet(list.map(s => `brand_org_type:${s}`)), r.mGet(list.map(s => `brand_org_name:${s}`)),
      Promise.all(list.map(s => r.hGet(`brand_owner_photo:${s}`, 'venue')))]);
    // …and each one for the Team page: name, kind and its profile picture
    const out = { venues: [], labels: [], accounts: [] };
    list.forEach((s, i) => {
      const name = String(names[i] || cfg[s]?.name || '').trim(), type = types[i] || cfg[s]?.type || 'venue';
      if (name && (type === 'venue' || type === 'label')) {
        out[type === 'label' ? 'labels' : 'venues'].push(name);
        if (!out.accounts.some(a => a.name === name && a.kind === type)) out.accounts.push({ name, kind: type, photo: photos[i] || '' });
      }
    });
    for (const k of ['venues', 'labels']) out[k] = [...new Set(out[k])].sort((x, y) => x.localeCompare(y));
    out.accounts.sort((x, y) => x.kind.localeCompare(y.kind) || x.name.localeCompare(y.name));
    return out;
  });
}
const requestsKey = target => `la_link_requests:${target}`;
const ADOPTED = 'la_adopted';   // email → the account their own kit moved into (adoptKit)
const PERSON_NAMES = 'la_person_name';   // email → their own name (a Viewer's Profile)
const PROFILE_KEY = 'la_profile';   // account → JSON { city, bio } (Profile page); an artist's own kit: "<kit>|<owner>"
// An artist's profile lives with their own kit (api/_kits.js), so every venue and label that invited them reads the
// same genres, links, city and bio for their sets: an account's own kit (owner 'venue') is the account's profile
const profileField = kit => kit.owner === 'venue' ? kit.slug : kit.slug + '|' + kit.owner;
async function readKitProfile(r, kit) {
  const [genres, links, extra] = await Promise.all([r.hGet(`brand_owner_genres:${kit.slug}`, kit.owner), r.hGet(`brand_owner_links:${kit.slug}`, kit.owner), r.hGet(PROFILE_KEY, profileField(kit))]);
  let e = {}; try { e = JSON.parse(extra || '{}') || {}; } catch {}
  return { genres: genres || '', links: links || '', city: e.city || '', bio: e.bio || '' };
}
const LINKED = 'la_linked';   // "<account>|<owner>" → the account linked into that folder (by @username)
const HANDLE = /^[a-z0-9](?:[a-z0-9._]{1,28})[a-z0-9]$/;
// Names nobody can take: they would pass for local / assets™ itself or a role on it
const RESERVED = /^(admin|administrator|root|system|support|help|info|billing|security|abuse|legal|privacy|terms|team|staff|official|verified|moderator|mod|api|www|mail|email|noreply|no.reply|postmaster|localassets|local.assets|local_assets|la|claude|anthropic|vercel|everyone|here)$/;
const rateKey = (what, who) => `la_rate:${what}:${who}`;
// At most max in window seconds for this action and who; true once over (the counter starts on the first)
async function overLimit(r, what, who, max, window) {
  const k = rateKey(what, who), n = await r.incr(k);
  if (n === 1) await r.expire(k, window);
  return n > max;
}
// A notification's picture: the profile picture its sender uses in Brand Kit (the account's own, or an artist's
// folder photo), as a small square image sent with the note. Each one is made once and kept a week.
// meta: { src, photo } (a photo fills a circle; a logo needs room round it), else the picture alone
export async function avatarOf(r, slug, owner, meta) {
  if (!slug || !owner) return meta ? { src: '', photo: false } : '';
  // A folder linked to an artist's own kit: the kit's picture
  const kit = await homeOf(r, slug, owner).catch(() => null);
  if (kit) { slug = kit.slug; owner = kit.owner; }
  // As Brand Kit shows it: the picture picked as their profile picture, else their newest photo, else their newest logo
  let url = await r.hGet(`brand_owner_photo:${slug}`, owner);
  if (!url) {
    const srcKey = `la_avatar_src2:${slug}|${owner}`;
    url = await r.get(srcKey);
    if (url == null) {
      url = '';
      for (const cat of ['photos', 'logos', 'animations']) {
        try {
          const page = await list({ prefix: `${prefixFor(slug)}${owner}/${cat}/`, limit: 200 });
          const img = page.blobs.filter(b => /\.(png|jpe?g|webp|gif|svg|heic|heif)$/i.test(b.pathname)).sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0];
          if (img) { url = img.url; break; }
        } catch (e) { console.error('[brand] avatar list', slug, owner, e.message); }
      }
      await r.set(srcKey, url, { EX: 600 });   // looked up again after 10 minutes (a new photo then shows)
    }
  }
  if (!url) return meta ? { src: '', photo: false } : '';
  const isPhoto = /\/photos\//.test(decodeURIComponent(url));
  const done = src => meta ? { src, photo: isPhoto } : src;
  const key = 'la_avatar4:' + crypto.createHash('sha1').update(url).digest('hex');
  const kept = await r.get(key);
  if (kept != null) return done(kept);
  let out = '';
  try {
    const b = await brandBytes(url, 25e6);
    if (b?.buf) {
      const sharp = (await import('sharp')).default;
      // A photo fills the square edge to edge, cropped to its middle. A logo isn't zoomed in: any empty border round
      // it is trimmed off, then it is fitted whole (a square logo fills it; another shape has dark space behind it)
      const photo = /\/photos\//.test(decodeURIComponent(url));
      const base = () => sharp(b.buf, { animated: false, density: 300 }).rotate();
      let src = photo ? null : await base().trim({ threshold: 12 }).toBuffer().catch(() => null);
      if (!src) src = await base().toBuffer();
      out = 'data:image/webp;base64,' + (await sharp(src).resize(96, 96, { fit: photo ? 'cover' : 'contain', position: 'attention', background: { r: 24, g: 24, b: 27, alpha: 1 } }).flatten({ background: '#18181b' }).webp({ quality: 82 }).toBuffer()).toString('base64');
    }
  } catch (e) { console.error('[brand] avatar', slug, owner, e.message); }
  await r.set(key, out, { EX: 7 * 86400 });   // none (or unreadable) is kept too, so it isn't tried on every open
  return done(out);
}
// Every account an email belongs to as an artist or record label (MEMBERS_KEY), as which folder
async function foldersOf(r, email) {
  try { return JSON.parse(await r.hGet(MEMBERS_KEY, String(email || '').toLowerCase()) || '[]').filter(m => m.slug && OWNER.test(m.owner || '') && getVenuesConfig()[m.slug]); } catch { return []; }
}
const blobsIn = async prefix => { const out = []; let cursor; do { const page = await list({ prefix, cursor, limit: 1000 }); out.push(...page.blobs); cursor = page.hasMore ? page.cursor : undefined; } while (cursor); return out; };
const cleanHandle = v => String(v || '').trim().replace(/^@+/, '').toLowerCase();
const ownerSlug = name => String(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  if (req.method !== 'GET' && session?.venueSlug) { const _p = await pausedBy(session.venueSlug); if (_p) return sendPaused(res, _p); }
  const slug = session.venueSlug;
  if (!slug) return res.status(403).json({ error: 'No venue for this account' });

  try {
    // ?logosFor=EXAMPLE VENUE|EXAMPLE RECORDS: the logos of other accounts on the platform with those names (a session's venue
    // or record label that has its own account), for the session tiles. Their own Brand Kit logos only, already public links.
    // ?invitedBy=1: the venues and record labels that invited this person (Billing's "Through"), each with its
    // name, @username and profile picture (a small data: image, as Brand Kit draws it), to open that account
    if (req.method === 'GET' && req.query?.invitedBy) {
      const seen = new Set();
      const mine = (await venueChoicesTyped(session.email)).filter(v => v.invited && !seen.has(v.slug) && seen.add(v.slug));
      // The account this artist is opened in comes first: an invited artist's, or the account's own owners and admins
      // looking at one of its artists (nobody invited them by email, the account itself holds them). Pressing it
      // goes back to that account itself
      if (session.member && slug) {
        const at = mine.findIndex(v => v.slug === slug);
        if (at > 0) mine.unshift(mine.splice(at, 1)[0]);
        if (at < 0) {
          const [nm, ty] = await withRedis(r => Promise.all([r.get(`brand_org_name:${slug}`), r.get(`brand_org_type:${slug}`)])).catch(() => ['', '']);
          const cfg = getVenuesConfig()[slug] || {};
          mine.unshift({ slug, as: '', name: String(nm || cfg.name || slug).trim(), type: ty || cfg.type || 'venue' });
        }
      }
      const accounts = mine.length ? await withRedis(r => Promise.all(mine.map(async v => {
        const [handle, pic] = await Promise.all([r.hGet(USERNAME_OF, v.slug).catch(() => ''), avatarOf(r, v.slug, 'venue', true).catch(() => ({ src: '', photo: false }))]);
        return { slug: v.slug, as: v.as || '', name: v.name || v.slug, kind: v.type === 'label' ? 'label' : 'venue', handle: handle || '', photo: pic.src || '', isPhoto: !!pic.photo };
      }))) : [];
      return res.status(200).json({ accounts });
    }
    if (req.method === 'GET' && req.query?.logosFor) {
      const key = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const wanted = new Set(String(req.query.logosFor).split('|').map(key).filter(Boolean).slice(0, 30));
      // Every account's name in one read; pictures and files only for the few asked for (not every account's)
      const cfg = getVenuesConfig(), all = Object.keys(cfg).filter(s => s !== slug);
      const allNames = all.length ? await withRedis(r => r.mGet(all.map(s => `brand_org_name:${s}`))).catch(() => []) : [];
      const slugs = [], seenKey = new Set();
      all.forEach((s, i) => { const k = key(allNames[i] || cfg[s]?.name); if (k && wanted.has(k) && !seenKey.has(k)) { seenKey.add(k); slugs.push(s); } });
      const orgNames = slugs.map(s => allNames[all.indexOf(s)]);
      const photos = slugs.length ? await withRedis(r => Promise.all(slugs.map(s => r.hGet(`brand_owner_photo:${s}`, 'venue')))).catch(() => []) : [];
      const out = {};
      await Promise.all(slugs.map(async (s, i) => {
        const k = key(orgNames[i] || cfg[s]?.name);
        if (!k || out[k]) return;
        const imgs = [];
        try {
          const page = await list({ prefix: `${prefixFor(s)}venue/`, limit: 200 });
          for (const b of page.blobs) {
            const m = parsePath(b.pathname, s);
            if (m && /\.(png|jpe?g|svg|webp|gif)$/i.test(m.name) && (m.category === 'logos' || m.category === 'photos')) imgs[m.category === 'logos' ? 'unshift' : 'push']({ url: b.url, name: m.name, logo: m.category === 'logos' });
          }
        } catch (e) { console.error('[brand] logosFor', s, e.message); }
        const prof = photos[i] && imgs.find(x => x.url === photos[i]);
        if (prof) imgs.splice(imgs.indexOf(prof), 1), imgs.unshift(prof);
        if (imgs.length) out[k] = imgs.slice(0, 8);
      }));
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).json({ logos: out });
    }
    // ?profile=1: the account's public details (Profile page): its name, @username, genres, city, a short bio and
    // links, used for YouTube and SoundCloud titles, descriptions and tags
    if (req.method === 'GET' && req.query?.profile) {
      // A Viewer seat: their own account (their name and @username), not the account's details
      if (session.viewer) {
        const me = String(session.email || '').toLowerCase();
        const ps = personSlug(me);
        const [name, handle, photo] = await withRedis(r => Promise.all([r.hGet(PERSON_NAMES, me), r.hGet(USERNAME_OF_EMAIL, me), r.hGet(`brand_owner_photo:${ps}`, 'artist-self')]));
        return res.status(200).json({ self: true, type: 'viewer', name: name || '', username: handle || '', email: me, photo: photo || '', photoAt: `brand/${ps}/artist-self/photos/`, privateStore: privateBrand() });
      }
      // An invited artist: their own, kept with their kit (the name is the one the venue or label gave them)
      if (session.member) {
        // The account's owners and admins on one of its own artists or labels (no login of their own): theirs to fill
        // in, kept with that folder; the name stays the folder's (renamed in Brand Kit), and there's no @username
        if (session.member.viewAs) {
          const held = await withRedis(async r => {
            if (await homeOf(r, slug, session.member.owner)) return null;
            const kit = { slug, owner: session.member.owner };
            const p = await readKitProfile(r, kit);
            const pic = await avatarOf(r, slug, kit.owner, true).catch(() => ({ src: '' }));
            return { type: String(kit.owner).startsWith('label-') ? 'label' : 'artist', name: session.member.name, nameFixed: true, username: '', member: true, held: true, ...p,
              photo: (await r.hGet(`brand_owner_photo:${slug}`, kit.owner)) || pic.src || '', photoAt: `brand/${slug}/${kit.owner}/photos/`, privateStore: privateBrand() };
          });
          if (held) return res.status(200).json(held);
        }
        const out = await withRedis(async r => {
          const kit = await homeOf(r, slug, session.member.owner);
          if (!kit) return null;
          // A local / assets admin viewing as this artist: the artist's @username (to see, not to change), not the admin's
          const me = String(session.email || '').toLowerCase(), viewing = !!session.member.viewAs || platformAdmins().includes(me);
          const [p, own] = await Promise.all([readKitProfile(r, kit), viewing ? (kit.email ? r.hGet(USERNAME_OF_EMAIL, kit.email) : null) : r.hGet(USERNAME_OF_EMAIL, me)]);
          const handle = own || (kit.owner === 'venue' ? await r.hGet(USERNAME_OF, kit.slug) : '');
          const pic = await avatarOf(r, kit.slug, kit.owner, true).catch(() => ({ src: '' }));
          return { type: String(session.member.owner).startsWith('label-') ? 'label' : 'artist', name: session.member.name, nameFixed: true, username: handle || '', member: true, ...(viewing ? { viewing: true } : {}), ...p,
            photo: (await r.hGet(`brand_owner_photo:${kit.slug}`, kit.owner)) || pic.src || '', photoAt: viewing ? '' : `brand/${kit.slug}/${kit.owner}/photos/`, privateStore: privateBrand() };
        });
        return out ? res.status(200).json(out) : res.status(404).json({ error: 'Your profile opens once your access is set up' });
      }
      const p = await withRedis(r => Promise.all([
        r.get(`brand_org_type:${slug}`), r.get(`brand_org_name:${slug}`), r.hGet(USERNAME_OF, slug),
        r.hGet(`brand_owner_genres:${slug}`, 'venue'), r.hGet(`brand_owner_links:${slug}`, 'venue'), r.hGet(PROFILE_KEY, slug),
        r.hGet(`brand_owner_photo:${slug}`, 'venue'), avatarOf(r, slug, 'venue', true).catch(() => ({ src: '' })),
      ]));
      const extra = (() => { try { return JSON.parse(p[5] || '{}') || {}; } catch { return {}; } })();
      // Its profile picture (the one picked in Brand Kit, else its newest photo or logo), and where a new one goes
      return res.status(200).json({ type: ORG_TYPES.includes(p[0]) ? p[0] : 'venue', name: p[1] || getVenuesConfig()[slug]?.name || '', username: p[2] || '',
        genres: p[3] || '', links: p[4] || '', city: extra.city || '', bio: extra.bio || '', viewer: !!session.viewer,
        photo: p[6] || p[7]?.src || '', photoAt: `brand/${slug}/venue/photos/`, privateStore: privateBrand() });
    }
    // ?places=1: how many artists, record labels and venues the plan lets this account add, how many it has, and
    // the plan that gives more (nav-component.js, for every "+ New artist / venue / label…" in a menu)
    if (req.method === 'GET' && req.query?.places) {
      if (session.member) return res.status(200).json({ places: null });
      const out = await withRedis(async r => {
        const { taken, limits, type, plan } = await ownerPlaces(r, slug);
        const lim = v => v === Infinity ? null : v;
        const places = Object.fromEntries(['artist', 'label', 'venue'].map(k => [k, { used: taken[k].length, limit: lim(limits[k]) }]));
        // The paid plan offered to this kind of account, when it isn't the one they're on
        const next = (OFFERED[type] || OFFERED.venue).find(id => id !== plan && id !== 'dj-trial');
        const p = next ? planForType((await readPlans(r)).find(x => x.id === next) || null, type) : null;
        const upgrade = p && p.price > 0 ? { plan: p.id, name: p.name, price: p.price, limits: Object.fromEntries(['artist', 'label', 'venue'].map(k => [k, lim(ownerLimit(type, p.id, k))])) } : null;
        return { places, upgrade };
      }).catch(e => { console.error('[brand] places', e.message); return { places: null }; });
      return res.status(200).json(out);
    }
    // ?notifications=1: the bell (nav-component.js): this person's notes and, for the account's own people, the
    // account's, newest first, with how many came since they last opened it
    if (req.method === 'GET' && req.query?.notifications) {
      // A page of them: offset (how many shown already) and limit (how many more, up to 50)
      const offset = Math.max(0, Math.min(20000, Number(req.query.offset) || 0)), limit = Math.max(1, Math.min(50, Number(req.query.limit) || 10));
      const end = Math.max(offset + limit, 200) - 1;   // enough of each list to merge, and to count what's new
      const [mine, acct, readAt] = await withRedis(r => Promise.all([r.lRange(notesKey(personOf(session.email)), 0, end), session.member ? [] : r.lRange(notesKey(slug), 0, end), r.get(notesReadKey(session.email))])).catch(() => [[], [], null]);
      const all = [...mine, ...acct].map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean).sort((a, b) => b.at - a.at);
      const notes = all.slice(offset, offset + limit), more = all.length > offset + limit;
      if (!offset) console.log('[notes] read', slug, session.member ? 'as ' + session.member.owner : 'account', '·', all.length, 'kept');
      // Each sender's profile picture, looked up once per sender
      const pics = {};
      // Notes from before pictures were kept: the sender found by name among the accounts
      if (notes.some(n => !n.pic)) {
        const key = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        const cfg = getVenuesConfig(), slugs = Object.keys(cfg);
        const names = await withRedis(r => Promise.all(slugs.map(s => r.get(`brand_org_name:${s}`)))).catch(() => []);
        const bySlug = {}; slugs.forEach((s, i) => { bySlug[key(names[i] || cfg[s]?.name)] = s; bySlug[key(cfg[s]?.name)] = bySlug[key(cfg[s]?.name)] || s; });
        for (const n of notes) if (!n.pic && bySlug[key(n.who)]) n.pic = [bySlug[key(n.who)], 'venue'];
      }
      await withRedis(async r => { for (const n of notes) if (Array.isArray(n.pic)) { const k = n.pic.join('|'); if (!(k in pics)) pics[k] = await avatarOf(r, n.pic[0], n.pic[1]); n.avatar = pics[k]; delete n.pic; } }).catch(e => console.error('[brand] avatars', e.message));
      const seen = Number(readAt) || 0;
      return res.status(200).json({ notes, more, readAt: seen, unread: all.filter(n => n.at > seen).length });
    }
    // ?linkRequests=1: only the requests waiting for this person's answer (the popup on every page, nav-component.js)
    if (req.method === 'GET' && req.query?.linkRequests) {
      const asks = await withRedis(r => Promise.all([r.hVals(requestsKey(personOf(session.email))), session.member ? [] : r.hVals(requestsKey(slug))])).catch(() => [[], []]);
      const list = asks.flat().map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
      return res.status(200).json({ linkRequests: [...new Map(list.map(q => [q.id, q])).values()] });
    }
    if (req.method === 'GET') {
      // An artist's or label's own account made from an invited artist's login without a plan sign-up (Accounts):
      // their kit and @username come into it now, as they do when they sign up themselves (adoptKit)
      if (!session.member && !session.viewer) await withRedis(r => adoptOwner(r, slug)).catch(e => console.error('[brand] adopt', e.message));
      const files = [];
      let cursor;
      do {
        const page = await list({ prefix: prefixFor(slug), cursor, limit: 1000 });
        for (const b of page.blobs) {
          const meta = parsePath(b.pathname, slug);
          if (meta) files.push({ ...meta, url: b.url, downloadUrl: b.downloadUrl, link: 'https://local-assets.com/asset/' + b.pathname.slice('brand/'.length), size: b.size, uploadedAt: b.uploadedAt });
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      // Folders linked to an artist's own kit (api/_kits.js): that kit's files (theirs, read only here), shown with
      // the files this account added to the folder for that artist (its own, for that artist only)
      const kits = await withRedis(r => homesOf(r, slug)).catch(() => ({}));
      const kitPins = {};
      for (const [o, h] of Object.entries(kits)) {
        for (const b of await blobsIn(`brand/${h.slug}/${h.owner}/`).catch(() => [])) {
          const meta = parsePath(b.pathname, h.slug);
          if (meta) files.push({ ...meta, owner: o, kit: true, url: b.url, downloadUrl: b.downloadUrl, link: 'https://local-assets.com/asset/' + b.pathname.slice('brand/'.length), size: b.size, uploadedAt: b.uploadedAt });
        }
        const pin = await withRedis(r => r.hGet(`brand_owner_photo:${h.slug}`, h.owner)).catch(() => null);
        if (pin) kitPins[o] = pin;
      }
      files.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
      const [orgType, orgName, savedNames, pinned, watermark, labelArtists, fileLabels, hiddenOwners, ownerGenres, ownerLinks, artistLabels] = await withRedis(r => Promise.all([
        r.get(`brand_org_type:${slug}`), r.get(`brand_org_name:${slug}`),
        r.hGetAll(`brand_owner_names:${slug}`), r.hGetAll(`brand_owner_photo:${slug}`),
        readWatermark(r, slug), r.hGetAll(`brand_label_artist:${slug}`), r.hGetAll(`brand_file_label:${slug}`),
        r.sMembers(`brand_hidden_owners:${slug}`),
        r.hGetAll(`brand_owner_genres:${slug}`), r.hGetAll(`brand_owner_links:${slug}`), r.hGetAll(`brand_artist_label:${slug}`),
      ])).catch(() => [null, null, {}, {}, cleanWatermark(), {}, {}, [], {}, {}, {}]);
      // Folders linked to an artist's own kit: what the artist wrote in their Profile (genres, links, city, bio) is
      // what this account publishes their sets with; the account's own notes stay where the artist left one empty
      const ownerCity = {}, ownerBio = {}, genresOf = { ...(ownerGenres || {}) }, linksOf = { ...(ownerLinks || {}) };
      await withRedis(async r => { for (const [o, kit] of Object.entries(kits)) {
        const p = await readKitProfile(r, kit);
        if (p.genres) genresOf[o] = p.genres; if (p.links) linksOf[o] = p.links; if (p.city) ownerCity[o] = p.city; if (p.bio) ownerBio[o] = p.bio;
      } }).catch(e => console.error('[brand] kit profiles', e.message));
      // A deleted artist, venue or label stays out of every list (the Brand Kit, and the dropdowns on the other
      // pages), even when its name is still saved, until files are added to it again
      // …and a record label or venue whose own account was deleted (its link to it ended then, its name stayed here):
      // its folder is cleared now, so the name isn't offered again (deleting an account does this itself, _links.js)
      const goneOrgs = await withRedis(async r => {
        const deleted = new Set(await r.sMembers('la_deleted').catch(() => []) || []), cfgNow = getVenuesConfig(), out = [];
        // The local / assets account has no Brand Kit (nowhere to delete a folder): a record label or venue folder
        // there stays only while it's linked to an account that still exists; any other is a leftover, cleared
        const adminAcct = slug === (process.env.BILLING_ADMIN_VENUE || 'local-assets-admin') || /^local\s*[\/-]?\s*assets\b/i.test(String(cfgNow[slug]?.name || '').trim());
        if (adminAcct) {
          for (const o of Object.keys(savedNames || {})) {
            if (!/^(label|venue)-/.test(o)) continue;
            const to = await r.hGet(LINKED, slug + '|' + o);
            if (to && !to.startsWith('person:') && cfgNow[to]) continue;
            await forgetFolder(r, slug, o);
            console.log('[brand] leftover folder on the local / assets account cleared', o);
            out.push(o);
          }
          return out;
        }
        if (!deleted.size) return out;
        for (const [o, nm] of Object.entries(savedNames || {})) {
          const m = /^(label|venue)-(.+)$/.exec(o); if (!m) continue;
          const was = [m[2], ownerSlug(nm)].find(s2 => deleted.has(s2) && !cfgNow[s2]);   // deleted, and no account by it now
          if (!was || await r.hGet(LINKED, slug + '|' + o)) continue;                     // still linked to an account: kept
          await forgetFolder(r, slug, o);
          console.log('[brand] folder of a deleted account cleared', slug, o);
          out.push(o);
        }
        return out;
      }).catch(() => []);
      const ownerNames = Object.fromEntries(Object.entries(savedNames || {}).filter(([o]) => !goneOrgs.includes(o) && (!(hiddenOwners || []).includes(o) || files.some(f => f.owner === o))));
      // A venue or label linked into a folder: by the name it goes by now
      const linkedNow = await withRedis(r => linkedOrgNames(r, slug)).catch(() => ({}));
      for (const o of Object.keys(ownerNames)) if (linkedNow[o]) ownerNames[o] = linkedNow[o];
      // Videos: their watermarked copy in Cloud Storage (Mux), and whether it's ready to download
      const vids = files.filter(f => f.category === 'videos');
      if (vids.length) {
        const map = await withRedis(r => r.hGetAll(videoWmKey(slug))).catch(() => ({}));
        await Promise.all(vids.map(async f => {
          const key = decodeURIComponent(new URL(f.url).pathname.slice(1));
          let v = null; try { v = JSON.parse(map?.[key] || 'null'); } catch {}
          if (!v) return;
          if (!v.ready && session.muxAuth) {
            const a = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(v.assetId)}`, { headers: { Authorization: session.muxAuth }, signal: AbortSignal.timeout(8000) }).then(r => r.ok ? r.json() : null).then(d => d?.data).catch(() => null);
            if (a?.status === 'errored') v.error = true;
            if (a && (a.static_renditions?.status === 'ready' || (a.static_renditions?.files || []).some(x => x.status === 'ready'))) { v.ready = true; await withRedis(r => r.hSet(videoWmKey(slug), key, JSON.stringify(v))).catch(() => {}); }
          }
          f.watermarked = { ready: !!v.ready, error: !!v.error, url: v.ready ? `https://stream.mux.com/${v.pid}/highest.mp4?download=${encodeURIComponent(f.name.replace(/\.[^.]+$/, '') + '-watermarked')}` : null, play: `https://stream.mux.com/${v.pid}.m3u8` };
        }));
      }
      // "Other" files carry what they are, as typed when uploading ("Press kit", "Tech rider")
      for (const f of files) {
        const key = decodeURIComponent(new URL(f.url).pathname.slice(1));
        if (fileLabels?.[key]) f.label = fileLabels[key];
      }
      // Profile photo per owner: the one picked with "Use as artist photo", else the newest photo
      const ownerPhotos = {};
      for (const f of files) {
        if (f.category === 'photos' && !ownerPhotos[f.owner]) ownerPhotos[f.owner] = f.url;
      }
      const ownerPhotosPicked = [];   // owners whose profile picture was chosen (not just their newest photo)
      for (const [owner, url] of Object.entries({ ...(pinned || {}), ...kitPins })) {
        if (files.some(f => f.url === url)) { ownerPhotos[owner] = url; ownerPhotosPicked.push(owner); }
      }
      const lut = await withRedis(r => r.get(`brand_lut:${slug}`)).catch(() => null);
      // An artist with access: only their own folder, and the account's logos to download
      if (session.member) {
        const own = session.member.owner;
        // Their own folder (to change), the account's own (venue or label) and any record label linked to
        // them (to view and download)
        // Every record label in the account (and any linked to the artist)
        // (not one the account removed: its Brand Kit hides it, and so does theirs)
        const removed = new Set(hiddenOwners || []);
        const labels = [...new Set([...files.map(f => f.owner), ...Object.keys(ownerNames || {}), ...Object.keys(labelArtists || {})].filter(o => /^label-/.test(o) && !removed.has(o)))];
        // A record label with access also sees its artists' folders (to view and download)
        const itsArtists = own.startsWith('label-') ? [...Object.entries(artistLabels || {}).filter(([, l]) => l === own).map(([a]) => a), ...(/^artist-/.test((labelArtists || {})[own] || '') ? [labelArtists[own]] : [])] : [];
        const seen = [own, 'venue', ...labels, ...itsArtists];
        const mine = files.filter(f => seen.includes(f.owner));
        const pick = obj => Object.fromEntries(Object.entries(obj || {}).filter(([o]) => seen.includes(o)));
        // The account's own folder keeps the account's name (the page would otherwise show the artist's)
        const [myHandle, myAsk] = await withRedis(r => Promise.all([r.hGet(USERNAME_OF_EMAIL, String(session.email).toLowerCase()), r.hVals(requestsKey(personOf(session.email)))])).catch(() => [null, []]);
        // A local / assets admin opening the account as this artist ("view as"): the artist's own @username, to see
        // and not to change (theirs is the admin's)
        const ownAccess = await withRedis(r => r.hGet(`artist_access:${slug}`, own)).then(v => JSON.parse(v || '[]')).catch(() => []);
        const viewing = !!session.member.viewAs || !ownAccess.map(e => String(e).toLowerCase()).includes(String(session.email).toLowerCase());
        const theirHandle = viewing ? await withRedis(async r => {
          const h = await homeOf(r, slug, own).catch(() => null);
          if (h?.email) return r.hGet(USERNAME_OF_EMAIL, h.email);
          if (h?.slug) return r.hGet(USERNAME_OF, h.slug);
          return null;
        }).catch(() => null) : null;
        // The account's owner or admin viewing as this artist: what they add goes in the account's folder for the
        // artist (theirs to change), not in the artist's own kit (the artist's)
        const myKit = session.member.viewAs ? null : kits[own];
        return res.status(200).json({ privateStore: privateBrand(), lut: '', files: mine, orgType: ORG_TYPES.includes(orgType) ? orgType : 'venue', orgName: orgName || getVenuesConfig()[slug]?.name || '', member: { owner: own, name: session.member.name, readOnly: seen.filter(o => o !== own), artists: itsArtists, home: myKit ? `brand/${myKit.slug}/${myKit.owner}/` : '', ...(viewing ? { viewing: true } : {}) },
          username: (viewing ? theirHandle : myHandle) || '', linkRequests: (myAsk || []).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean),
          labelArtists: Object.fromEntries(labels.map(l => [l, (labelArtists || {})[l] === own ? own : 'venue'])),
          ownerNames: { ...pick(ownerNames), [own]: (ownerNames || {})[own] || session.member.name }, // their own photo, and the account's chosen logo so the dashboard shows the venue's or label's logo
          ownerPhotos: pick(ownerPhotos), ownerPhotosPicked: ownerPhotosPicked.filter(o => seen.includes(o)),
          ownerGenres: pick(genresOf), ownerLinks: pick(linksOf), ownerCity: pick(ownerCity), ownerBio: pick(ownerBio), hiddenOwners: [],
          // The account's watermark, as the venue or label set it (theirs to change, not the artist's)
          watermark: watermark || cleanWatermark() });
      }
      // Who has been given access to each artist's folder (Give access)
      const access = await withRedis(r => r.hGetAll(`artist_access:${slug}`)).then(m => Object.fromEntries(Object.entries(m || {}).map(([k, v]) => { try { return [k, JSON.parse(v)]; } catch { return [k, []]; } }))).catch(() => ({}));
      // The account's @username, and the requests to link it waiting either way
      const [username, linkRequests, mineAsk, linkSent] = await withRedis(r => Promise.all([
        r.hGet(USERNAME_OF, slug), r.hVals(requestsKey(slug)), r.hVals(requestsKey(personOf(session.email))), r.hVals(`la_link_sent:${slug}`),
      ])).catch(() => [null, [], [], []]);
      const parse = l => (l || []).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
      // Invites: every artist and record label the account has, how far each one got (invited, signed up with a
      // @username, waiting to accept, linked) and the places the plan has left
      const sent = parse(linkSent);
      const roster = await withRedis(async r => {
        const { taken, limits } = await ownerPlaces(r, slug);
        const [linked, invitedAt, cancelled, addedAt] = await Promise.all([linksOfAcct(r, slug), r.hGetAll(`brand_invited_at:${slug}`), r.sMembers(cancelledKey(slug)), r.hGetAll(addedKey(slug))]);
        const emails = [...new Set(Object.values(access).flat())];
        const handles = emails.length ? await r.hmGet(USERNAME_OF_EMAIL, emails) : [];
        const handleOf = Object.fromEntries(emails.map((e, i) => [e, handles[i] || '']));
        const handleOfTarget = async t => t.startsWith('person:') ? (await r.hGet(USERNAME_OF_EMAIL, t.slice(7))) || '' : (await r.hGet(USERNAME_OF, t)) || '';
        const rows = [];
        for (const owner of [...taken.artist, ...taken.label]) {
          const wait = sent.find(q => q.owner === owner), to = (linked || {})[owner];
          rows.push({ owner, kind: owner.split('-')[0], name: (savedNames || {})[owner] || wait?.name || owner.replace(/^[a-z]+-/, '').replace(/-/g, ' ').toUpperCase(),
            people: (access[owner] || []).map(e => ({ email: e, username: handleOf[e] })),
            linked: to ? await handleOfTarget(to) : null, waiting: wait ? { id: wait.id, username: wait.username, at: wait.at } : null,
            invitedAt: Number((invitedAt || {})[owner]) || wait?.at || null,
            addedAt: Number((addedAt || {})[owner]) || Number((invitedAt || {})[owner]) || wait?.at || 0 });
        }
        const lim = v => (v === Infinity ? null : v);
        return { rows, places: { artist: { used: taken.artist.length, limit: lim(limits.artist) }, label: { used: taken.label.length, limit: lim(limits.label) } }, cancelled: cancelled || [] };
      }).catch(e => { console.error('[brand] invites', e.message); return { rows: [], places: null, cancelled: [] }; });
      const gone = new Set(roster.cancelled);
      // An artist's own account: the venues and record labels they work with (the ones that linked their @username
      // into a folder, or gave them access), offered on Upload Asset and Edit session beside their Brand Kit's
      const connected = orgType === 'artist' ? await connectedOf(slug, session.email).catch(() => ({ venues: [], labels: [] })) : undefined;
      // ...and their Brand Kits, to open and download (each one's own kit; theirs to change, so read only here)
      const sharedKits = [];
      if (orgType === 'artist') await withRedis(async r => {
        const accounts = await worksWith(r, slug, session.email), cfg = getVenuesConfig();
        const myLinks = await linksTo(r, [slug, personOf(session.email)]);
        for (const s2 of accounts) {
          const [type, name] = await Promise.all([r.get(`brand_org_type:${s2}`), r.get(`brand_org_name:${s2}`)]);
          const kind = (type || cfg[s2]?.type) === 'label' ? 'label' : 'venue', key = kind + '-' + String(s2).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          if (!OWNER.test(key) || ownerNames?.[key]) continue;
          // Its own kit, and what it added for this artist in their folder there (by @username link or by access)
          const access = await r.hGetAll(`artist_access:${s2}`) || {};
          const theirFolders = myLinks.map(([k2]) => k2).filter(k2 => k2.startsWith(s2 + '|')).map(k2 => k2.slice(s2.length + 1))
            .concat(Object.entries(access).filter(([, v]) => { try { return JSON.parse(v).map(e => String(e).toLowerCase()).includes(String(session.email).toLowerCase()); } catch { return false; } }).map(([o2]) => o2));
          let n = 0;
          for (const folder of ['venue', ...new Set(theirFolders)]) {
            let cursor;
            do {
              const page = await list({ prefix: `brand/${s2}/${folder}/`, cursor, limit: 1000 });
              for (const b of page.blobs) { const meta = parsePath(b.pathname, s2); if (meta && meta.owner === folder) { files.push({ ...meta, owner: key, ...(folder !== 'venue' ? { forYou: true } : {}), url: b.url, downloadUrl: b.downloadUrl, size: b.size, uploadedAt: b.uploadedAt }); n++; } }
              cursor = page.hasMore ? page.cursor : undefined;
            } while (cursor);
          }
          if (n) { sharedKits.push(key); ownerNames[key] = String(name || cfg[s2]?.name || s2).toUpperCase(); }
        }
      }).catch(e => console.error('[brand] shared kits', e.message));
      return res.status(200).json({ ...(connected ? { connected } : {}), privateStore: privateBrand(), access, username: username || '', linkRequests: parse(linkRequests).concat(parse(mineAsk)), linkSent: sent, invites: roster.rows, places: roster.places, kits: [...Object.keys(kits), ...sharedKits], sharedKits, lut: lut || '', files: gone.size ? files.filter(f => !gone.has(f.owner)) : files, orgType: ORG_TYPES.includes(orgType) ? orgType : 'venue', orgName: orgName || '', ownerNames: ownerNames || {}, ownerPhotos, ownerPhotosPicked, ownerGenres: genresOf, ownerLinks: linksOf, ownerCity, ownerBio, watermark, labelArtists: labelArtists || {}, artistLabels: artistLabels || {}, hiddenOwners: [...new Set([...(hiddenOwners || []), ...gone])] });
    }

    if (req.method !== 'POST') return res.status(405).end();
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});

    // Where a file's folder is: this account's own (kslug = slug), or an invited artist's own kit (their files)
    const myKit = session.member && !session.member.viewAs ? await withRedis(r => homeOf(r, slug, session.member.owner)).catch(() => null) : null;
    const kitPrefix = myKit ? `brand/${myKit.slug}/${myKit.owner}/` : '';
    let kslug = slug;
    try { const p0 = decodeURIComponent(new URL(String(body.url || '')).pathname.slice(1)); if (kitPrefix && p0.startsWith(kitPrefix)) kslug = myKit.slug; } catch {}
    // An artist with access changes only their own folder (their own kit): its files, photo and details, and uploads into it
    if (session.member) {
      const own = session.member.owner;
      const ownFile = u => { try { const p = decodeURIComponent(new URL(String(u || '')).pathname.slice(1)); return kitPrefix ? p.startsWith(kitPrefix) && !!parsePath(p, myKit.slug) : parsePath(p, slug)?.owner === own; } catch { return false; } };
      const ok = !body.action ? true
        : ['setPhoto', 'move', 'setFileLabel', 'delete', 'watermarkVideo'].includes(body.action) ? ownFile(body.url)
        : body.action === 'setOwnerDetails' || body.action === 'brandAdded' ? body.owner === own
        // Their own @username, and requests to add them
        : ['setUsername', 'checkUsername', 'answerLink', 'readNotifications', 'setProfile', 'qrShare', 'qrPeek', 'qrLink'].includes(body.action) ? true : false;
      if (!ok) return res.status(403).json({ error: 'Artists can change only their own Brand Kit folder' });
    }

    // A Viewer seat: its own @username and its notifications, nothing else
    // …and their own profile picture (Profile page), kept in their own folder, not the account's
    const viewerAt = session.viewer ? `brand/${personSlug(session.email)}/artist-self/photos/` : '';
    if (session.viewer && (body.type === 'blob.generate-client-token' || body.action === 'setPhoto')) {
      if (body.action === 'setPhoto') {
        let vp = ''; try { vp = decodeURIComponent(new URL(String(body.url || '')).pathname.slice(1)); } catch {}
        if (!vp.startsWith(viewerAt) || !/\.(png|jpe?g|webp)$/i.test(vp)) return res.status(400).json({ error: 'Pick a photo (JPG, PNG or WebP)' });
        await withRedis(r => r.hSet(`brand_owner_photo:${personSlug(session.email)}`, 'artist-self', String(body.url)));
        return res.status(200).json({ owner: 'artist-self', url: String(body.url) });
      }
    } else if (session.viewer && !['setUsername', 'checkUsername', 'readNotifications', 'setPersonName'].includes(body.action))
      return res.status(403).json({ error: 'You\'re a Viewer on this account: you can open and download, not change anything. Ask an admin of the account.' });

    // @usernames: every account picks one (Brand Kit), so a record label or venue can find an artist (or a venue a
    // record label) and ask to link them. The artist accepts in their own Brand Kit; then their sign-in emails get
    // access to the label's account, as with Give access, and their folder appears there.
    // Whose @username this sign-in sets: the account's (its owner, in Brand Kit; or signing up an account that has
    // none yet, which is then theirs too), else the person's own
    const email = String(session.email || '').toLowerCase();
    // A @username held by an account of this person's own (one they set up, or their kit moved into, adoptKit)
    // is theirs too: signed in as an invited artist, they use it as they are
    const ownHeld = async (r, held) => !!held && !held.startsWith('person:') && ((await r.hGet(ADOPTED, email)) === held || findVenuesByEmail(email).some(v => !v.member && v.slug === held && accountLogins(held, getVenuesConfig()[held]).some(l => !l.added && l.email === email)));
    const usernameTarget = async r => {
      if (session.member || session.viewer) return personOf(email);
      if (body.signup) return (await r.hGet(USERNAME_OF, slug)) ? personOf(email) : slug;
      return slug;
    };
    // A change in a Brand Kit folder, told to the others with it: an invited artist's or label's own folder → the
    // account; the account changing someone's folder → them; its own folder → everyone with access
    const noteFolder = async (r, owner, did, prep) => {
      if (await overLimit(r, 'brandnote', slug + '|' + owner, 30, 3600)) return;
      const kindOf = o => o.startsWith('label-') ? 'label' : o.startsWith('venue-') ? 'venue' : 'artist';
      // An invited artist's own kit is shown in every venue and label they belong to: each of them hears of it
      if (session.member) {
        const where = (await foldersOf(r, email)).filter(m => kindOf(m.owner) === kindOf(owner));
        for (const m of where.length ? where : [{ slug, owner }]) await notify(r, m.slug, { who: session.member.name, kind: kindOf(owner), pic: [m.slug, m.owner], what: did + ' ' + prep + ' their Brand Kit', href: '/brand' });
        return;
      }
      const fromName = (await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug, kind = await accountTypeOf(r, slug);
      const access = await r.hGetAll(`artist_access:${slug}`) || {};
      const people = owner === 'venue' ? Object.values(access).flatMap(v => { try { return JSON.parse(v); } catch { return []; } }) : (() => { try { return JSON.parse(access[owner] || '[]'); } catch { return []; } })();
      for (const e of [...new Set(people)]) if (e !== email) await notify(r, personOf(e), { who: fromName, kind, pic: [slug, 'venue'], what: did + ' ' + prep + (owner === 'venue' ? ' their Brand Kit' : ' your Brand Kit folder'), href: '/brand' });
    };
    // Files added to a Brand Kit folder (Upload files, once a batch is done): an artist's or label's own → the
    // account hears of it; the account adding to someone's folder → they do; to its own → everyone with access
    if (body.action === 'brandAdded') {
      const owner = String(body.owner || ''), n = Math.max(1, Math.min(500, Number(body.count) || 1)), cat = String(body.category || 'other');
      if (!(owner === 'venue' || OWNER.test(owner)) || !CATEGORIES.includes(cat)) return res.status(400).json({ error: 'Invalid' });
      const one = { logos: 'logo', animations: 'GIF animation', covers: 'cover', artwork: 'artwork', posts: 'Instagram post', photos: 'photo', videos: 'video', guidelines: 'guideline', fonts: 'font', looks: 'look', other: 'file' }[cat];
      const what = n === 1 ? (cat === 'artwork' ? 'new artwork' : 'a new ' + one) : n + ' new ' + (cat === 'artwork' ? 'artworks' : one + 's');
      await withRedis(r => noteFolder(r, owner, 'added ' + what, 'to')).catch(e => console.error('[brand] brandAdded', e.message));
      return res.status(200).json({ ok: true });
    }
    // The bell opened: everything in it is read now
    if (body.action === 'readNotifications') {
      await withRedis(r => r.set(notesReadKey(email), String(Date.now())));
      return res.status(200).json({ ok: true });
    }
    if (body.action === 'setUsername') {
      // A local / assets admin viewing an account as one of its artists: their @username is the artist's to pick
      if (session.member && (session.member.viewAs || platformAdmins().includes(email))) return res.status(403).json({ error: 'You\'re viewing as this artist: their @username is theirs to pick' });
      const u = cleanHandle(body.username);
      if (!HANDLE.test(u)) return res.status(400).json({ error: 'Use 3 to 30 letters, numbers, dots or underscores' });
      if (RESERVED.test(u)) return res.status(409).json({ error: '@' + u + ' is already taken' });
      const out = await withRedis(async r => {
        if (await overLimit(r, 'setname', email, 10, 3600)) return { status: 429, error: 'Too many changes: try again in an hour' };
        const target = await usernameTarget(r);
        // Their own account's @username, signed in as an invited artist: it's theirs here too, and stays the account's
        const held = await r.hGet(USERNAMES, u);
        if (held && held !== target && target === personOf(email) && await ownHeld(r, held)) { await r.hSet(USERNAME_OF_EMAIL, email, u); return { status: 200 }; }
        // Claimed in one step, so two people can't both get the same name
        if (!(await r.hSetNX(USERNAMES, u, target)) && (await r.hGet(USERNAMES, u)) !== target) return { status: 409, error: '@' + u + ' is already taken' };
        const was = target === slug ? await r.hGet(USERNAME_OF, slug) : await r.hGet(USERNAME_OF_EMAIL, email);
        if (was && was !== u && (await r.hGet(USERNAMES, was)) === target) await r.hDel(USERNAMES, was);
        if (target === slug) {
          await r.hSet(USERNAME_OF, slug, u);
          // The person who signed it up has it as theirs too (unless they already have their own)
          const mine = await r.hGet(USERNAME_OF_EMAIL, email);
          if (!mine || mine === was) await r.hSet(USERNAME_OF_EMAIL, email, u);
        } else {
          await r.hSet(USERNAME_OF_EMAIL, email, u);
          // Signed up after an invite: each venue or label that invited them hears of it, once
          if (!was) for (const m of JSON.parse(await r.hGet(MEMBERS_KEY, email) || '[]'))
            await notify(r, m.slug, { who: m.name, handle: u, pic: [m.slug, m.owner], kind: String(m.owner || '').startsWith('label-') ? 'label' : 'artist', what: 'signed up as @' + u, href: '/brand' });
        }
        return { status: 200 };
      });
      return res.status(out.status).json(out.status === 200 ? { username: u } : { error: out.error });
    }
    if (body.action === 'checkUsername') {
      const u = cleanHandle(body.username);
      if (!HANDLE.test(u) || RESERVED.test(u)) return res.status(200).json({ available: false });
      const [taken, target, over, own] = await withRedis(async r => { const t = await r.hGet(USERNAMES, u); return [t, await usernameTarget(r), await overLimit(r, 'lookup', email, 300, 600), await ownHeld(r, t)]; });
      if (over) return res.status(429).json({ error: 'Too many lookups: try again in a few minutes' });
      return res.status(200).json({ available: !taken || taken === target || own });
    }
    if (body.action === 'findUsername' || body.action === 'requestLink') {
      const u = cleanHandle(body.username);
      const out = await withRedis(async r => {
        // Lookups and requests are counted, so no one can list every @username or flood people with requests
        if (await overLimit(r, 'lookup', email, 300, 600)) return { status: 429, error: 'Too many lookups: try again in a few minutes' };
        const to = HANDLE.test(u) ? await r.hGet(USERNAMES, u) : null;
        // A person (someone who signs in with access, without an account of their own): an artist
        const person = to && to.startsWith('person:') ? to.slice(7) : '';
        const cfg = to && !person && getVenuesConfig()[to];
        if (!cfg && !person) return { status: 404, error: 'No account found' };
        if (to === slug || person === email) return { status: 400, error: 'That\'s you' };
        const toType = person ? 'artist' : await accountTypeOf(r, to), myType = await accountTypeOf(r, slug);
        const known = person ? JSON.parse(await r.hGet(MEMBERS_KEY, person) || '[]').find(m => /^artist-/.test(m.owner || '')) : null;
        const name = person ? (known?.name || u.toUpperCase()) : (await r.get(`brand_org_name:${to}`)) || cfg.name || u;
        // An artist joins a record label or venue; a record label joins a venue
        const kind = toType === 'artist' ? 'artist' : toType === 'label' && myType !== 'artist' ? 'label' : null;
        if (!kind || myType === 'artist') return { status: 400, error: '@' + u + ' is a ' + toType + ' account: only artists and record labels can be added' };
        // The folder it goes into: the one Link was pressed on, else the folder this person already has here
        // (invited by email, then signed up), else a new one from the name. Never a second folder for one person
        const mine = async o => OWNER.test(o) && o.startsWith(kind + '-') && !!((await r.hGet(`brand_owner_names:${slug}`, o)) || (await r.hGet(`artist_access:${slug}`, o)));
        let owner = String(body.owner || '');
        if (!(await mine(owner))) {
          owner = '';
          if (person) for (const [o, v] of Object.entries(await r.hGetAll(`artist_access:${slug}`) || {})) { try { if (o.startsWith(kind + '-') && JSON.parse(v).map(x => String(x).toLowerCase()).includes(person.toLowerCase())) { owner = o; break; } } catch {} }
          if (!owner) owner = kind + '-' + ownerSlug(name);
        }
        if (body.action === 'findUsername') return { status: 200, found: { username: u, name, kind } };
        if ((await r.hGet(`brand_owner_names:${slug}`, owner)) && (await r.hGet(LINKED, slug + '|' + owner)) === to) return { status: 409, error: name + ' is already linked' };
        const label = kind === 'artist' && /^label-[a-z0-9-]+$/.test(String(body.label || '')) ? String(body.label) : '';
        const refused = await planRefuses(r, slug, owner);
        if (refused) return { status: 403, error: refused };
        if (await overLimit(r, 'ask', slug + '>' + to, 3, 86400)) return { status: 429, error: 'You\'ve asked ' + name + ' several times today: give them time to answer' };
        if (await overLimit(r, 'mail', slug, 50, 86400)) return { status: 429, error: 'That\'s the most invites for one day: try again tomorrow' };
        const id = crypto.randomBytes(8).toString('hex'), at = Date.now();
        const fromName = (await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug;
        // One request between two accounts: asking again replaces it
        for (const [k, v] of Object.entries(await r.hGetAll(requestsKey(to)) || {})) { try { if (JSON.parse(v).from === slug) { await r.hDel(requestsKey(to), k); await r.hDel(`la_link_sent:${slug}`, k); } } catch {} }
        await r.hSet(requestsKey(to), id, JSON.stringify({ id, from: slug, fromName, fromType: myType, owner, name, label, kind, at }));
        await r.hSet(`la_link_sent:${slug}`, id, JSON.stringify({ id, to, username: u, owner, name, label, kind, at }));
        await notify(r, to, { who: fromName, kind: myType, pic: [slug, 'venue'], what: kind === 'label' ? 'wants to add you as their record label' : 'wants to add you as one of their artists', href: '/brand' });
        return { status: 200, id, to, name, fromName, myType, kind };
      });
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      if (out.found) return res.status(200).json({ found: out.found });
      // The artist hears of it by email too (an email that can't be sent doesn't undo the request)
      let emailed = false;
      const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
      const to = out.to.startsWith('person:') ? [out.to.slice(7)] : accountLogins(out.to, getVenuesConfig()[out.to]).map(l => l.email);
      if (key && to.length) {
        const m = linkRequestEmail({ name: out.name, from: out.fromName, fromType: out.myType, kind: out.kind });
        const r = await new Resend(key).emails.send({ from: mailFrom(), replyTo: session.email, to, subject: m.subject, html: m.html, text: m.text }).catch(e => ({ error: e }));
        emailed = !r?.error;
      }
      return res.status(200).json({ requested: { id: out.id, name: out.name }, emailed });
    }
    // Invite by name and email (Invite artist or label): someone already on local / assets™ (they have a @username)
    // is asked first, and added once they accept; anyone else gets their folder now and an email to sign up (they
    // pick their @username then, and other venues and labels can add them later the same way)
    if (body.action === 'inviteByEmail') {
      const owner = String(body.owner || ''), name = String(body.name ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
      const invitee = String(body.email || '').trim().toLowerCase();
      if (!/^(artist|label)-[a-z0-9-]+$/.test(owner) || !name) return res.status(400).json({ error: 'Enter their name' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(invitee)) return res.status(400).json({ error: 'Enter their email' });
      if (invitee === email) return res.status(400).json({ error: 'That\'s your own email' });
      const label = owner.startsWith('artist-') && /^label-[a-z0-9-]+$/.test(String(body.label || '')) ? String(body.label) : '';
      const out = await withRedis(async r => {
        const myType = await accountTypeOf(r, slug);
        if (myType === 'artist') return { status: 400, error: 'An artist account is one artist: there is no one to invite' };
        const refused = await planRefuses(r, slug, owner);
        if (refused) return { status: 403, error: refused };
        // Every invite sends an email from us: a cap a day per account, and per address
        if (await overLimit(r, 'mail', slug, 50, 86400)) return { status: 429, error: 'That\'s the most invites for one day: try again tomorrow' };
        if (await overLimit(r, 'mailto', slug + '>' + invitee, 3, 86400)) return { status: 429, error: 'You\'ve invited ' + invitee + ' several times today' };
        const fromName = (await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug;
        const handle = await r.hGet(USERNAME_OF_EMAIL, invitee);
        const to = handle ? await r.hGet(USERNAMES, handle) : null;
        if (to && to !== slug) {
          if ((await r.hGet(LINKED, slug + '|' + owner)) === to) return { status: 409, error: name + ' is already added' };
          const id = crypto.randomBytes(8).toString('hex'), at = Date.now(), kind = owner.split('-')[0];
          for (const [k, v] of Object.entries(await r.hGetAll(requestsKey(to)) || {})) { try { if (JSON.parse(v).from === slug) { await r.hDel(requestsKey(to), k); await r.hDel(`la_link_sent:${slug}`, k); } } catch {} }
          await r.hSet(requestsKey(to), id, JSON.stringify({ id, from: slug, fromName, fromType: myType, owner, name, label, kind, at }));
          await r.hSet(`la_link_sent:${slug}`, id, JSON.stringify({ id, to, username: handle, owner, name, label, kind, at }));
          await notify(r, to, { who: fromName, kind: myType, pic: [slug, 'venue'], what: kind === 'label' ? 'wants to add you as their record label' : 'wants to add you as one of their artists', href: '/brand' });
          return { status: 200, requested: true, handle, fromName, myType, to };
        }
        await r.hSet(`brand_owner_names:${slug}`, owner, name);
        await r.sRem(`brand_hidden_owners:${slug}`, owner); await r.sRem(cancelledKey(slug), owner);
        await r.hSet(`brand_invited_at:${slug}`, owner, String(Date.now())); await r.hSetNX(addedKey(slug), owner, String(Date.now()));
        if (label) await r.hSet(`brand_artist_label:${slug}`, owner, label);
        const acc = await grantMember(r, slug, owner, name, invitee, true);
        await refreshRegistry(r);
        await notify(r, personOf(invitee), { who: fromName, kind: myType, pic: [slug, 'venue'], what: owner.startsWith('label-') ? 'added you as their record label' : 'added you as one of their artists', href: '/brand' });
        return { status: 200, requested: false, access: acc, fromName };
      });
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      let emailed = false;
      const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
      if (key) {
        const to = out.requested && !out.to.startsWith('person:') ? accountLogins(out.to, getVenuesConfig()[out.to]).map(l => l.email) : [invitee];
        const m = out.requested ? linkRequestEmail({ name, from: out.fromName, fromType: out.myType, kind: owner.split('-')[0] })
          : accessInviteEmail({ artist: name, account: getVenuesConfig()[slug]?.name || slug, email: invitee, kind: owner.startsWith('label-') ? 'label' : 'artist' });
        const r = await new Resend(key).emails.send({ from: mailFrom(), replyTo: session.email, to, subject: m.subject, html: m.html, text: m.text }).catch(e => ({ error: e }));
        emailed = !r?.error;
      }
      return res.status(200).json(out.requested ? { requested: true, username: out.handle, emailed } : { requested: false, access: out.access, emailed });
    }
    // Share profile (Profile → the picture): a QR code of this account (or this artist), good for an hour. Whoever
    // scans it and confirms is linked with it at once, either way round (a label or venue adds the artist, a venue
    // adds the label): showing the code in person is the yes a request would wait for.
    // Who a sign-in is here: an invited artist is themself (person:<email>), anyone else the account
    const qrWho = () => session.member ? personOf(email) : slug;
    const qrType = async (r, who) => who.startsWith('person:') ? 'artist' : await accountTypeOf(r, who);
    const qrName = async (r, who) => {
      if (who.startsWith('person:')) {
        const known = JSON.parse(await r.hGet(MEMBERS_KEY, who.slice(7)) || '[]').find(m => /^artist-/.test(m.owner || ''));
        return known?.name || (await r.hGet(PERSON_NAMES, who.slice(7))) || String((await r.hGet(USERNAME_OF_EMAIL, who.slice(7))) || who.slice(7).split('@')[0]).toUpperCase();
      }
      return (await r.get(`brand_org_name:${who}`)) || getVenuesConfig()[who]?.name || who;
    };
    const qrHandle = (r, who) => who.startsWith('person:') ? r.hGet(USERNAME_OF_EMAIL, who.slice(7)) : r.hGet(USERNAME_OF, who);
    const qrPic = async (r, who) => {
      if (!who.startsWith('person:')) return avatarOf(r, who, 'venue', true);
      const m = JSON.parse(await r.hGet(MEMBERS_KEY, who.slice(7)) || '[]').find(x => /^artist-/.test(x.owner || ''));
      return m ? avatarOf(r, m.slug, m.owner, true) : { src: '', photo: false };
    };
    // Which one adds the other: an account (not an invited artist) adds an artist, or a venue adds a label
    const qrAdds = (a, ta, tb) => !a.startsWith('person:') && ((tb === 'artist' && (ta === 'label' || ta === 'venue')) || (tb === 'label' && ta === 'venue'));
    if (body.action === 'qrShare') {
      if (session.viewer || session.member?.viewAs) return res.status(403).json({ error: 'Only the account itself can share it' });
      const out = await withRedis(async r => {
        if (await overLimit(r, 'qr', email, 60, 3600)) return { status: 429, error: 'Too many codes: try again in a while' };
        const token = crypto.randomBytes(12).toString('hex'), who = qrWho();
        await r.set(`la_qr:${token}`, JSON.stringify({ who, by: email, at: Date.now() }), { EX: 3600 });
        return { status: 200, token, kind: await qrType(r, who), handle: (await qrHandle(r, who)) || '' };
      });
      return res.status(out.status).json(out.status === 200 ? out : { error: out.error });
    }
    if (body.action === 'qrPeek' || body.action === 'qrLink') {
      const token = String(body.token || '').replace(/[^a-f0-9]/g, '');
      if (session.viewer) return res.status(403).json({ error: 'You\'re a Viewer on this account: ask an admin of the account to scan it' });
      if (session.member?.viewAs) return res.status(403).json({ error: 'You\'re viewing as an artist: sign in as the account to scan it' });
      const out = await withRedis(async r => {
        if (await overLimit(r, 'lookup', email, 300, 600)) return { status: 429, error: 'Too many lookups: try again in a few minutes' };
        let q = null; try { q = JSON.parse(await r.get(`la_qr:${token}`) || 'null'); } catch {}
        if (!q?.who) return { status: 404, error: 'This code has expired. Ask them to open it again.' };
        const them = q.who, me = qrWho();
        if (!them.startsWith('person:') && !getVenuesConfig()[them]) return { status: 410, error: 'That account no longer exists' };
        if (them === me || q.by === email) return { status: 400, error: 'That\'s your own code' };
        const [tMe, tThem] = [await qrType(r, me), await qrType(r, them)];
        const name = await qrName(r, them), pic = await qrPic(r, them).catch(() => ({ src: '', photo: false }));
        const shown = { name, kind: tThem, handle: (await qrHandle(r, them)) || '', photo: pic.src || '', isPhoto: !!pic.photo };
        const from = qrAdds(me, tMe, tThem) ? me : qrAdds(them, tThem, tMe) ? them : '';
        const to = from === me ? them : me;
        const kind = from ? ((from === me ? tThem : tMe) === 'artist' ? 'artist' : 'label') : '';
        const toName = from === me ? name : await qrName(r, me);
        const owner = kind ? kind + '-' + ownerSlug(toName) : '';
        const already = !!owner && (await r.hGet(LINKED, from + '|' + owner)) === to;
        if (body.action === 'qrPeek') return { status: 200, found: Object.assign(shown, { can: !!from && !already, already, adds: from === me ? 'you' : from ? 'them' : '', myKind: tMe }) };
        if (!from) return { status: 400, error: (tMe === tThem ? 'Two ' + (tMe === 'label' ? 'record label' : tMe) + ' accounts' : 'These two accounts') + ' can\'t be linked: a record label or venue adds an artist, and a venue adds a record label' };
        if (already) return { status: 409, error: 'You\'re already linked with ' + name };
        const refused = await planRefuses(r, from, owner);
        if (refused) return { status: 403, error: from === me ? refused : name + ' can\'t add more right now: their plan is full' };
        await r.del(`la_qr:${token}`);   // one scan, one link
        // Any request still waiting between the two is answered by this
        for (const [k, v] of Object.entries(await r.hGetAll(requestsKey(to)) || {})) { try { if (JSON.parse(v).from === from) { await r.hDel(requestsKey(to), k); await r.hDel(`la_link_sent:${from}`, k); } } catch {} }
        await r.hSet(`brand_owner_names:${from}`, owner, toName);
        await r.sRem(`brand_hidden_owners:${from}`, owner); await r.sRem(cancelledKey(from), owner); await r.hSetNX(addedKey(from), owner, String(Date.now()));
        await linkSet(r, from, owner, to);
        const emails = to.startsWith('person:') ? [to.slice(7)] : accountLogins(to, getVenuesConfig()[to]).map(l => l.email);
        for (const e of emails) await grantMember(r, from, owner, toName, e, true);
        await refreshRegistry(r);
        const fromName = await qrName(r, from), fromType = await qrType(r, from);
        await notify(r, to, { who: fromName, kind: fromType, pic: [from, 'venue'], what: kind === 'label' ? 'added you as their record label' : 'added you as one of their artists', href: '/brand' });
        await notify(r, from, { who: toName, kind, handle: (await qrHandle(r, to)) || '', pic: to.startsWith('person:') ? [from, owner] : [to, 'venue'], what: 'linked with you by QR code', href: '/brand' });
        return { status: 200, linked: true, name, adds: from === me ? 'you' : 'them' };
      });
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      return res.status(200).json(out.found ? { found: out.found } : out);
    }

    if (body.action === 'answerLink' || body.action === 'cancelLink') {
      const id = String(body.id || '').replace(/[^a-f0-9]/g, '');
      const out = await withRedis(async r => {
        // The artist answers a request they got; the label or venue takes back one it sent
        // (a request to the person: theirs wherever they're signed in; to the account: its owners')
        const ask = [personOf(email), ...(session.member ? [] : [slug])];
        let q = null, to = '';
        if (body.action === 'answerLink') { for (const t of ask) { try { q = JSON.parse(await r.hGet(requestsKey(t), id) || 'null'); } catch {} if (q) { to = t; break; } } }
        else { try { q = JSON.parse(await r.hGet(`la_link_sent:${slug}`, id) || 'null'); } catch {} to = q?.to || ''; }
        if (!q) return { status: 404, error: 'This request has already been answered or taken back' };
        const from = body.action === 'answerLink' ? q.from : slug;
        await r.hDel(requestsKey(to), id); await r.hDel(`la_link_sent:${from}`, id);
        // The other side hears of it: the label or venue that asked, or the one who was asked
        const handleOfTo = to.startsWith('person:') ? await r.hGet(USERNAME_OF_EMAIL, to.slice(7)) : await r.hGet(USERNAME_OF, to);
        if (body.action === 'cancelLink') await notify(r, to, { who: q.fromName || ((await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug), kind: await accountTypeOf(r, slug), pic: [slug, 'venue'], what: 'took back their request to add you' });
        else await notify(r, from, { who: q.name, handle: handleOfTo || '', kind: q.kind, pic: to.startsWith('person:') ? [from, q.owner] : [to, 'venue'], what: body.accept ? 'accepted your invite' : 'declined your invite', href: '/brand' });
        if (body.action === 'cancelLink' || !body.accept) return { status: 200, linked: false };
        if (!getVenuesConfig()[from]) return { status: 410, error: 'That account no longer exists' };
        const refused = await planRefuses(r, from, q.owner);
        if (refused) return { status: 403, error: q.fromName + ' can\'t add more right now: their plan is full' };
        await r.hSet(`brand_owner_names:${from}`, q.owner, q.name);
        await r.sRem(`brand_hidden_owners:${from}`, q.owner); await r.sRem(cancelledKey(from), q.owner); await r.hSetNX(addedKey(from), q.owner, String(Date.now()));
        if (q.label) await r.hSet(`brand_artist_label:${from}`, q.owner, q.label);
        await linkSet(r, from, q.owner, to);
        // The person, or everyone who signs in to the artist's account, opens the label's as that artist
        const emails = to.startsWith('person:') ? [to.slice(7)] : accountLogins(to, getVenuesConfig()[to]).map(l => l.email);
        for (const e of emails) await grantMember(r, from, q.owner, q.name, e, true);
        await refreshRegistry(r);
        return { status: 200, linked: true, fromName: q.fromName };
      });
      return res.status(out.status).json(out.status === 200 ? out : { error: out.error });
    }

    // Cancel an artist or record label (Invites): everyone with its access loses it at once, an invite still
    // waiting is taken back and any link ends, so its place on the plan is free. Its files stay, out of sight,
    // and come back if it's invited again under the same name.
    if (body.action === 'cancelInvite') {
      const owner = String(body.owner || '');
      if (!/^(artist|label)-[a-z0-9-]+$/.test(owner)) return res.status(400).json({ error: 'Choose an artist or record label' });
      await withRedis(async r => {
        const fromName = (await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug, myType = await accountTypeOf(r, slug);
        const gone = { who: fromName, kind: myType, pic: [slug, 'venue'], what: owner.startsWith('label-') ? 'removed you as their record label' : 'removed you from their artists' };
        const nm = (await r.hGet(`brand_owner_names:${slug}`, owner)) || '';
        for (const e of JSON.parse(await r.hGet(`artist_access:${slug}`, owner) || '[]')) {
          await grantMember(r, slug, owner, '', e, false); await notify(r, personOf(e), gone);
          // Nowhere else has them now: 10 days to move to a plan of their own (api/_orphans.js)
          await checkOrphan(r, e, { from: fromName, name: nm, kind: owner.startsWith('label-') ? 'label' : 'artist' }).catch(er => console.error('[brand] orphan', er.message));
        }
        const linkedTo = await r.hGet(LINKED, slug + '|' + owner);
        if (linkedTo && linkedTo.startsWith('person:') === false) await notify(r, linkedTo, gone);
        await r.hDel(`artist_access:${slug}`, owner);
        for (const [id, v] of Object.entries(await r.hGetAll(`la_link_sent:${slug}`) || {})) {
          try { const q = JSON.parse(v); if (q.owner === owner) { await r.hDel(`la_link_sent:${slug}`, id); await r.hDel(requestsKey(q.to), id); } } catch {}
        }
        await Promise.all([linkDel(r, slug + '|' + owner), r.hDel(`brand_owner_names:${slug}`, owner), r.hDel(`brand_invited_at:${slug}`, owner), r.hDel(addedKey(slug), owner),
          r.sAdd(`brand_hidden_owners:${slug}`, owner), r.sAdd(cancelledKey(slug), owner)]);
        await refreshRegistry(r);
      });
      return res.status(200).json({ ok: true });
    }
    // Send the sign-up invite again to the emails of an artist or record label that haven't signed up yet
    if (body.action === 'resendInvite') {
      const owner = String(body.owner || '');
      if (!/^(artist|label)-[a-z0-9-]+$/.test(owner)) return res.status(400).json({ error: 'Choose an artist or record label' });
      const out = await withRedis(async r => {
        const last = Number(await r.hGet(`brand_invite_resent:${slug}`, owner)) || 0;
        if (Date.now() - last < 60e3) return { status: 429, error: 'Sent a moment ago: give it a minute' };
        if (await overLimit(r, 'mail', slug, 50, 86400)) return { status: 429, error: 'That\'s the most invites for one day: try again tomorrow' };
        const acc = JSON.parse(await r.hGet(`artist_access:${slug}`, owner) || '[]');
        const handles = acc.length ? await r.hmGet(USERNAME_OF_EMAIL, acc) : [];
        const to = acc.filter((e, i) => !handles[i]);
        if (!to.length) return { status: 409, error: 'Everyone invited has signed up already' };
        await r.hSet(`brand_invite_resent:${slug}`, owner, String(Date.now()));
        return { status: 200, to, name: (await r.hGet(`brand_owner_names:${slug}`, owner)) || owner.replace(/^[a-z]+-/, '').replace(/-/g, ' ').toUpperCase() };
      });
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
      if (!key) return res.status(503).json({ error: 'Email isn\'t set up' });
      let sent = 0;
      for (const e of out.to) {
        const m = accessInviteEmail({ artist: out.name, account: getVenuesConfig()[slug]?.name || slug, email: e, kind: owner.startsWith('label-') ? 'label' : 'artist' });
        const x = await new Resend(key).emails.send({ from: mailFrom(), replyTo: session.email, to: e, subject: m.subject, html: m.html, text: m.text }).catch(err => ({ error: err }));
        if (!x?.error) sent++;
      }
      return sent ? res.status(200).json({ sent }) : res.status(502).json({ error: 'The email could not be sent' });
    }

    // Give an artist or record label access to the account (venues and record labels): they sign in with Google
    // using this email, and see only their own sets (a label: its artist's), the calendar and their Brand Kit folder
    if (body.action === 'grantAccess' || body.action === 'revokeAccess') {
      const owner = String(body.owner || ''), email = String(body.email || '').trim().toLowerCase();
      if (!/^(artist|label)-[a-z0-9-]+$/.test(owner)) return res.status(400).json({ error: 'Choose an artist or record label' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter their email' });
      const out = await withRedis(async r => {
        const type = (await r.get(`brand_org_type:${slug}`)) || (await r.get(`account_type:${slug}`)) || 'venue';
        if (type === 'artist') return { status: 400, error: 'An artist account is one artist: there is no one to give access to' };
        const nameOf = o => r.hGet(`brand_owner_names:${slug}`, o).then(n => n || o.replace(/^[a-z]+-/, '').replace(/-/g, ' ').toUpperCase());
        let name;
        name = await nameOf(owner);   // a record label: sees the sets of the artists added to it (api/_venues.js memberOf)
        if (body.action === 'grantAccess') {
          const refused = await planRefuses(r, slug, owner);
          if (refused) return { status: 403, error: refused };
          if (await overLimit(r, 'mail', slug, 50, 86400)) return { status: 429, error: 'That\'s the most invites for one day: try again tomorrow' };
          await r.hSet(`brand_owner_names:${slug}`, owner, name); await r.sRem(cancelledKey(slug), owner);
          await r.hSet(`brand_invited_at:${slug}`, owner, String(Date.now())); await r.hSetNX(addedKey(slug), owner, String(Date.now()));
        }
        const acc = await grantMember(r, slug, owner, name, email, body.action === 'grantAccess');
        await refreshRegistry(r);
        if (body.action === 'revokeAccess') await checkOrphan(r, email, { from: (await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug, name, kind: owner.startsWith('label-') ? 'label' : 'artist' }).catch(er => console.error('[brand] orphan', er.message));
        return { status: 200, access: acc, name };
      });
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      // The invite, from the account (an email that can't be sent doesn't undo the access)
      let emailed = false;
      if (body.action === 'grantAccess') {
        const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
        if (key) {
          const m = accessInviteEmail({ artist: out.name, account: getVenuesConfig()[slug]?.name || slug, email });
          const r = await new Resend(key).emails.send({ from: mailFrom(), replyTo: session.email, to: email, subject: m.subject, html: m.html, text: m.text }).catch(e => ({ error: e }));
          emailed = !r?.error;
        }
      }
      return res.status(200).json({ access: out.access, emailed });
    }

    // The Profile page: name, genres, city, bio and links in one save (the @username has its own, setUsername)
    // A person's own name (Profile, for a Viewer seat): shown with their @username, e.g. on the Team page
    if (body.action === 'setPersonName') {
      const name = String(body.name ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
      await withRedis(r => name ? r.hSet(PERSON_NAMES, String(session.email).toLowerCase(), name) : r.hDel(PERSON_NAMES, String(session.email).toLowerCase()));
      return res.status(200).json({ name });
    }
    if (body.action === 'setProfile') {
      const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f<>]/g, '').trim().slice(0, max);
      const name = clean(body.name, 60).replace(/\s+/g, ' '), city = clean(body.city, 60).replace(/\s+/g, ' '), bio = clean(body.bio, 600);
      const genres = clean(body.genres, 120).replace(/\s+/g, ' ');
      const links = String(body.links ?? '').split(/[\s,]+/).map(l => l.trim()).filter(l => /^https?:\/\/[^\s<>"]{3,200}$/i.test(l)).slice(0, 6).join('\n');
      if (session.member) {
        let kit = await withRedis(r => homeOf(r, slug, session.member.owner)).catch(() => null);
        // Viewing as one of the account's artists or labels: theirs to change only while it has no login of its own
        if (session.member.viewAs) {
          if (kit) return res.status(403).json({ error: `${session.member.name} has their own login: their Profile is theirs to fill in` });
          kit = { slug, owner: session.member.owner };
        }
        if (!kit) return res.status(400).json({ error: 'Your profile opens once your access is set up' });
        await withRedis(r => Promise.all([
          genres ? r.hSet(`brand_owner_genres:${kit.slug}`, kit.owner, genres) : r.hDel(`brand_owner_genres:${kit.slug}`, kit.owner),
          links ? r.hSet(`brand_owner_links:${kit.slug}`, kit.owner, links) : r.hDel(`brand_owner_links:${kit.slug}`, kit.owner),
          city || bio ? r.hSet(PROFILE_KEY, profileField(kit), JSON.stringify({ city, bio })) : r.hDel(PROFILE_KEY, profileField(kit)),
        ]));
        // Their name: the one every venue and label that invited them knows them by, and their folder there
        let shownName = session.member.name;
        if (name && !session.member.viewAs && session.member.owner.startsWith('artist-') && name.toUpperCase() !== String(session.member.name || '').toUpperCase()) {
          const out = await withRedis(r => renameArtistMember(r, String(session.email).toLowerCase(), session.member.name, name, kit)).catch(e => ({ error: e.message }));
          if (out.error) return res.status(out.status || 500).json({ error: out.error });
          shownName = out.name;
          await refreshRegistry().catch(() => {});
        }
        console.log('[brand] artist profile saved', kit.slug, kit.owner, 'by', session.email);
        return res.status(200).json({ name: shownName, genres, links, city, bio });
      }
      if (!name) return res.status(400).json({ error: 'Add a name' });
      const oldName = await withRedis(r => r.get(`brand_org_name:${slug}`)).catch(() => '') || getVenuesConfig()[slug]?.name || '';
      await withRedis(r => Promise.all([
        r.set(`brand_org_name:${slug}`, name),
        genres ? r.hSet(`brand_owner_genres:${slug}`, 'venue', genres) : r.hDel(`brand_owner_genres:${slug}`, 'venue'),
        links ? r.hSet(`brand_owner_links:${slug}`, 'venue', links) : r.hDel(`brand_owner_links:${slug}`, 'venue'),
        city || bio ? r.hSet(PROFILE_KEY, slug, JSON.stringify({ city, bio })) : r.hDel(PROFILE_KEY, slug),
      ]));
      await withRedis(r => propagateRename(r, slug, oldName, name)).catch(e => console.error('[brand] rename', e.message));
      console.log('[brand] profile saved', slug, 'by', session.email);
      return res.status(200).json({ name, genres, links, city, bio });
    }

    if (body.action === 'setOrg') {
      if (!ORG_TYPES.includes(body.orgType)) return res.status(400).json({ error: 'Unknown type' });
      const orgName = String(body.orgName ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
      const oldName = await withRedis(r => r.get(`brand_org_name:${slug}`)).catch(() => '') || getVenuesConfig()[slug]?.name || '';
      await withRedis(r => Promise.all([
        r.set(`brand_org_type:${slug}`, body.orgType),
        orgName ? r.set(`brand_org_name:${slug}`, orgName) : r.del(`brand_org_name:${slug}`),
      ]));
      if (orgName) await withRedis(r => propagateRename(r, slug, oldName, orgName)).catch(e => console.error('[brand] rename', e.message));
      return res.status(200).json({ orgType: body.orgType, orgName });
    }

    // A video in Brand Kit: a copy with the watermark burned in, made by Mux (the original stays as it is).
    // The artist's own watermark for an artist's folder, else the account's; w × h: the video's size (from the browser)
    if (body.action === 'watermarkVideo') {
      const url = String(body.url || '');
      let pathname = ''; try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch {}
      const meta = pathname.startsWith(prefixFor(kslug)) ? parsePath(pathname, kslug) : null;
      if (!meta || meta.category !== 'videos' || !/\.public\.blob\.vercel-storage\.com$/.test(new URL(url).hostname)) return res.status(403).json({ error: 'Not one of your videos' });
      if (!session.muxAuth) return res.status(409).json({ error: 'Your video storage is still being set up' });
      const w = Math.round(Number(body.w)) || 1920, h = Math.round(Number(body.h)) || 1080;
      const out = await withRedis(async r => {
        const artist = meta.owner.startsWith('artist-') ? ((await r.hGet(`brand_owner_names:${slug}`, meta.owner)) || meta.owner.slice(7).replace(/-/g, ' ')) : null;
        const wm = await resolveWatermark(r, slug, artist);
        if (!wm) return { status: 400, error: 'Your watermark is off or has nothing to add: set it up in Watermark first' };
        // The overlay at the video's own size and shape
        const base = h > w ? VERTICAL : HORIZONTAL, L = { ...base, H: Math.round(base.W * h / w) };
        const png = await renderWatermarkPng(wm, L, Math.max(base.W, w));
        if (!png) return { status: 400, error: 'Nothing to stamp' };
        const overlay = await put(`watermarks/${slug}/${crypto.randomBytes(6).toString('hex')}.png`, png, { access: 'public', contentType: 'image/png', addRandomSuffix: false });
        const mr = await fetch('https://api.mux.com/video/v1/assets', { method: 'POST', headers: { Authorization: session.muxAuth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ input: [{ url: await readUrl(url, 86400) }, { url: overlay.url, overlay_settings: { vertical_align: 'top', horizontal_align: 'left', width: '100%', opacity: '100%' } }],
            playback_policy: playbackPolicy(), video_quality: await videoQuality(slug), static_renditions: [{ resolution: 'highest' }], passthrough: `BRANDKIT // VIDEO // ${meta.name}`.slice(0, 255) }) });
        const d = await mr.json().catch(() => ({}));
        if (!mr.ok || !d.data) return { status: 502, error: d?.error?.messages?.[0] || 'Cloud Storage refused the video' };
        const v = { assetId: d.data.id, pid: d.data.playback_ids?.[0]?.id, ready: false };
        await r.hSet(videoWmKey(slug), pathname, JSON.stringify(v));
        return { status: 200, v };
      });
      return res.status(out.status).json(out.status === 200 ? { ok: true } : { error: out.error });
    }

    if (body.action === 'setWatermark') {
      const watermark = { ...cleanWatermark(body.watermark), at: Date.now() };
      await withRedis(r => r.set(watermarkKey(slug), JSON.stringify(watermark)));
      return res.status(200).json({ watermark });
    }

    // Genres and links of an artist (or venue / label): used for YouTube and SoundCloud publish details
    if (body.action === 'setOwnerDetails') {
      const owner = String(body.owner || '');
      if (!(owner === 'venue' || OWNER.test(owner))) return res.status(400).json({ error: 'Invalid brand kit' });
      const genres = String(body.genres ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
      const links = String(body.links ?? '').split(/[\s,]+/).map(l => l.trim()).filter(l => /^https?:\/\/[^\s<>"]{3,200}$/i.test(l)).slice(0, 6).join('\n');
      await withRedis(r => Promise.all([
        genres ? r.hSet(`brand_owner_genres:${slug}`, owner, genres) : r.hDel(`brand_owner_genres:${slug}`, owner),
        links ? r.hSet(`brand_owner_links:${slug}`, owner, links) : r.hDel(`brand_owner_links:${slug}`, owner),
      ]));
      return res.status(200).json({ owner, genres, links });
    }

    if (body.action === 'setOwnerName') {
      // Display name for an artist or venue brand kit, kept exactly as typed ("Example Venue")
      const owner = String(body.owner || '');
      const name  = String(body.name ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
      if (owner === 'venue' || !OWNER.test(owner) || !name) return res.status(400).json({ error: 'Invalid name' });
      // A new artist, record label or venue counts against what the account's type and plan allow
      const refused = await withRedis(r => planRefuses(r, slug, owner)).catch(() => null);
      if (refused) return res.status(403).json({ error: refused });
      // A record label's brand kit sits under the artist it belongs to
      const artist = String(body.artist || '');
      await withRedis(r => Promise.all([
        r.hSet(`brand_owner_names:${slug}`, owner, name),
        r.sRem(`brand_hidden_owners:${slug}`, owner), r.sRem(cancelledKey(slug), owner), r.hSetNX(addedKey(slug), owner, String(Date.now())),
        owner.startsWith('label-') && /^(venue|artist-[a-z0-9-]+)$/.test(artist) ? r.hSet(`brand_label_artist:${slug}`, owner, artist) : null,
        // An artist added to a record label: whoever has the label's access sees their sets
        owner.startsWith('artist-') && /^label-[a-z0-9-]+$/.test(String(body.label || '')) ? r.hSet(`brand_artist_label:${slug}`, owner, String(body.label)) : null,
        // …or taken off it (Edit artist: No record label)
        owner.startsWith('artist-') && body.label === '' ? r.hDel(`brand_artist_label:${slug}`, owner) : null,
      ]));
      if (owner.startsWith('artist-') && typeof body.label === 'string') await refreshRegistry().catch(() => {});
      return res.status(200).json({ owner, name });
    }

    if (body.action === 'deleteOwner') {
      // Remove an artist, venue or record label brand kit: every file in its folder, its saved name and photo
      const owner = String(body.owner || '');
      if (owner === 'venue' || !OWNER.test(owner)) return res.status(400).json({ error: 'This brand kit can\'t be deleted' });
      const prefix = `${prefixFor(slug)}${owner}/`;
      let cursor, removed = 0;
      do {
        const page = await list({ prefix, cursor, limit: 1000 });
        if (page.blobs.length) { await del(page.blobs.map(b => b.url)); removed += page.blobs.length; }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      await withRedis(r => Promise.all([r.hDel(`brand_owner_names:${slug}`, owner), r.hDel(`brand_owner_photo:${slug}`, owner), r.hDel(`brand_label_artist:${slug}`, owner), r.hDel(`brand_artist_label:${slug}`, owner),
        // A deleted record label: its artists stay, no longer in it
        r.hGetAll(`brand_artist_label:${slug}`).then(m => { const gone = Object.keys(m || {}).filter(a => m[a] === owner); return gone.length ? r.hDel(`brand_artist_label:${slug}`, gone) : null; }),
        // Artists also come from sessions: keep a deleted one out of the brand kit until files are added again
        r.sAdd(`brand_hidden_owners:${slug}`, owner),
        r.hDel(`brand_owner_genres:${slug}`, owner), r.hDel(`brand_owner_links:${slug}`, owner), linkDel(r, slug + '|' + owner), r.hDel(addedKey(slug), owner)]));
      // Gone everywhere at once: whoever had its access loses it (the account menu, sign-ins), and requests to
      // link it that are still waiting are withdrawn
      await withRedis(async r => {
        const fromName = (await r.get(`brand_org_name:${slug}`)) || getVenuesConfig()[slug]?.name || slug;
        for (const email of JSON.parse(await r.hGet(`artist_access:${slug}`, owner) || '[]')) {
          await grantMember(r, slug, owner, '', email, false);
          await checkOrphan(r, email, { from: fromName, kind: owner.startsWith('label-') ? 'label' : 'artist' }).catch(er => console.error('[brand] orphan', er.message));
        }
        await r.hDel(`artist_access:${slug}`, owner);
        for (const [id, v] of Object.entries(await r.hGetAll(`la_link_sent:${slug}`) || {})) {
          try { const q = JSON.parse(v); if (q.owner === owner) { await r.hDel(`la_link_sent:${slug}`, id); await r.hDel(`la_link_requests:${q.to}`, id); } } catch {}
        }
        await refreshRegistry(r);
      }).catch(e => console.error('[brand] delete owner access', e.message));
      return res.status(200).json({ ok: true, removed });
    }

    // The colour look (.cube) used on every vertical clip; an empty url turns it off
    if (body.action === 'setLut') {
      const url = String(body.url || '');
      if (!url) { await withRedis(r => r.del(`brand_lut:${slug}`)); return res.status(200).json({ lut: '' }); }
      let pathname = '';
      try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch {}
      const meta = pathname.startsWith(prefixFor(slug)) ? parsePath(pathname, slug) : null;
      if (!meta || meta.category !== 'looks' || !/\.cube$/i.test(pathname)) return res.status(400).json({ error: 'Pick one of your colour looks (.cube)' });
      await withRedis(r => r.set(`brand_lut:${slug}`, url));
      return res.status(200).json({ lut: url });
    }
    if (body.action === 'setPhoto') {
      const url = String(body.url || '');
      let pathname = '';
      try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch {}
      const meta = pathname.startsWith(prefixFor(kslug)) ? parsePath(pathname, kslug) : null;
      // A photo, or a logo image (never a GIF: a profile picture is a still image)
      const ok = meta && !/\.gif$/i.test(pathname) && (meta.category === 'photos' || (meta.category === 'logos' && /\.(png|jpe?g|webp|svg)$/i.test(pathname)));
      if (!ok) { console.log('[brand] setPhoto refused', slug, kslug, pathname || url.slice(0, 120), meta ? meta.category : 'outside this Brand Kit'); return res.status(400).json({ error: 'Pick one of your photos or logos' }); }
      await withRedis(r => r.hSet(`brand_owner_photo:${kslug}`, meta.owner, url));
      console.log('[brand] setPhoto', kslug, meta.owner, meta.category, 'by', session.email);
      return res.status(200).json({ owner: meta.owner, url });
    }

    if (body.action === 'move') {
      // Change a file's type: copy it under the new category folder, then remove the original.
      // Into Instagram posts: a new post of its own, or { post } to add it to an existing one.
      const url = String(body.url || '');
      let pathname = '';
      try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch {}
      const meta = pathname.startsWith(prefixFor(kslug)) ? parsePath(pathname, kslug) : null;
      if (!meta || !/\.public\.blob\.vercel-storage\.com$/.test(new URL(url).hostname)) return res.status(403).json({ error: 'Not your file' });
      if (!CATEGORIES.includes(body.category)) return res.status(400).json({ error: 'Unknown type' });
      const intoPost = body.category === 'posts' ? (POST_ID.test(String(body.post || '')) ? String(body.post) : newPostId()) : null;
      if (body.category === meta.category && (!intoPost || intoPost === meta.post)) return res.status(200).json({ ok: true, post: meta.post || null });
      const parts = pathname.slice(prefixFor(kslug).length).split('/');
      const fileName = parts[parts.length - 1];
      const to = prefixFor(kslug) + [parts[0], body.category].concat(intoPost ? [intoPost] : [], [fileName]).join('/');
      const moved = await copy(url, to, { access: 'public', addRandomSuffix: false });
      await del(url);
      return res.status(200).json({ ok: true, post: intoPost, url: moved.url });
    }

    if (body.action === 'copyTo') {
      // A file dragged onto another artist's, venue's or label's kit: a copy goes into that kit, same type.
      // A copy, not a move: the watermark, thumbnails and photos that use the original keep working.
      const url = String(body.url || '');
      let pathname = '';
      try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch {}
      const meta = pathname.startsWith(prefixFor(slug)) ? parsePath(pathname, slug) : null;
      if (!meta || !/\.public\.blob\.vercel-storage\.com$/.test(new URL(url).hostname)) return res.status(403).json({ error: 'Not your file' });
      const owner = String(body.owner || '');
      if (!OWNER.test(owner)) return res.status(400).json({ error: 'Which brand kit?' });
      if (owner === meta.owner) return res.status(200).json({ ok: true, same: true });
      const fileName = pathname.split('/').pop();
      const to = prefixFor(slug) + [owner, meta.category].concat(meta.category === 'posts' ? [newPostId()] : [], [fileName]).join('/');
      const copied = await copy(url, to, { access: 'public', addRandomSuffix: false, allowOverwrite: true });
      return res.status(200).json({ ok: true, url: copied.url });
    }

    if (body.action === 'setFileLabel') {
      const url = String(body.url || '');
      let pathname = '';
      try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch {}
      if (!pathname.startsWith(prefixFor(kslug)) || !parsePath(pathname, kslug)) return res.status(403).json({ error: 'Not your file' });
      const label = String(body.label ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
      await withRedis(r => label ? r.hSet(`brand_file_label:${kslug}`, pathname, label) : r.hDel(`brand_file_label:${kslug}`, pathname));
      return res.status(200).json({ label });
    }

    if (body.action === 'delete') {
      const url = String(body.url || '');
      let pathname;
      try { pathname = decodeURIComponent(new URL(url).pathname.slice(1)); } catch { pathname = ''; }
      if (!pathname.startsWith(prefixFor(kslug)) || !parsePath(pathname, kslug) ||
          !/\.public\.blob\.vercel-storage\.com$/.test(new URL(url).hostname)) {
        return res.status(403).json({ error: 'Not your file' });
      }
      await del(url);
      await withRedis(r => r.hDel(`brand_file_label:${kslug}`, pathname)).catch(() => {});
      // The others with this folder hear of it
      const gone = parsePath(pathname, kslug);
      const word = { logos: 'a logo', animations: 'a GIF animation', covers: 'a cover', artwork: 'artwork', posts: 'an Instagram post', photos: 'a photo', videos: 'a video', guidelines: 'a guideline', fonts: 'a font', looks: 'a look', other: 'a file' }[gone.category] || 'a file';
      await withRedis(r => noteFolder(r, gone.owner, 'removed ' + word, 'from')).catch(e => console.error('[brand] delete note', e.message));
      // A video's watermarked copy goes with it
      const vw = await withRedis(r => r.hGet(videoWmKey(slug), pathname)).catch(() => null);
      if (vw) {
        try { const v = JSON.parse(vw); if (v.assetId && session.muxAuth) await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(v.assetId)}`, { method: 'DELETE', headers: { Authorization: session.muxAuth } }).catch(() => {}); } catch {}
        await withRedis(r => r.hDel(videoWmKey(slug), pathname)).catch(() => {});
      }
      return res.status(200).json({ ok: true });
    }

    // Client upload handshake (token request from @vercel/blob/client upload()).
    const result = await handleUpload({
      body,
      request: req,
      // The private store once Brand Kit files are private (the page uploads with access 'private' then)
      ...(privateBrand() ? { token: process.env.LA_PRIVATE_READ_WRITE_TOKEN } : {}),
      onBeforeGenerateToken: async pathname => {
        // A Viewer: only their own profile picture
        if (session.viewer) {
          if (!pathname.startsWith(viewerAt) || pathname.slice(viewerAt.length).includes('/')) throw new Error('Viewers can only add their own profile picture');
          return { allowedContentTypes: ['image/png', 'image/jpeg', 'image/webp'], maximumSizeInBytes: 15 * 1024 * 1024, addRandomSuffix: true };
        }
        // An invited artist uploads into their own kit, shown in every venue and label they belong to
        if (session.member && kitPrefix) {
          if (!pathname.startsWith(kitPrefix) || !parsePath(pathname, myKit.slug)) throw new Error('Artists upload only to their own Brand Kit');
          return { allowedContentTypes: ALLOWED_TYPES, maximumSizeInBytes: MAX_BYTES, addRandomSuffix: true };
        }
        if (!pathname.startsWith(prefixFor(slug)) || !parsePath(pathname, slug)) {
          throw new Error('Invalid upload location');
        }
        if (session.member && parsePath(pathname, slug).owner !== session.member.owner) throw new Error('Artists upload only to their own folder');
        // A folder linked to an artist's own kit: only the artist changes it
        const linkedHere = await withRedis(r => homesOf(r, slug)).catch(() => ({}));
        if (linkedHere[parsePath(pathname, slug).owner]) throw new Error('Only the artist adds to their Brand Kit');
        return {
          allowedContentTypes: ALLOWED_TYPES,
          maximumSizeInBytes: MAX_BYTES,
          addRandomSuffix: true,
        };
      },
    });
    return res.status(200).json(result);
  } catch (e) {
    console.error('[brand]', e.message);
    return res.status(400).json({ error: e.message });
  }
}
