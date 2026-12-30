import { blist as list } from './_brandstore.js';
import { isFreePlan } from './_billing.js';

// Watermark for vertical clips, set on the Brand Kit page and stored in Redis per venue.
// When a clip job is queued, it is resolved to a concrete logo URL and saved on the job,
// so the clip worker never needs Redis or Blob access of its own.

export const WATERMARK_DEFAULTS = { enabled: true, logo: 'auto', position: 'bl', size: 'm', opacity: 0.9, text: null };
const POSITIONS = ['br', 'bl', 'tr', 'tl', 'cc'];   // cc: in the middle
const SIZES = ['s', 'm', 'l'];
// ffmpeg reads these; SVG is rasterised by the worker
const LOGO_FILE = /\.(png|svg|webp|jpe?g|gif)$/i;   // a GIF logo moves on the clips
// The worker draws watermark text with opentype.js, which reads these (not WOFF2)
export const TEXT_FONT_FILE = /\.(ttf|otf|woff)$/i;
const TEXT_POSITIONS = ['br', 'bl', 'tr', 'tl', 'cc'];
const BLOB_URL = /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\//;

export const watermarkKey = slug => `brand_watermark:${slug}`;

export function slugify(name) {
  return String(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

// Accepts user input from the Brand Kit page; anything unknown falls back to the default.
export function cleanWatermark(input = {}) {
  const w = { ...WATERMARK_DEFAULTS };
  if (typeof input.enabled === 'boolean') w.enabled = input.enabled;
  if (POSITIONS.includes(input.position)) w.position = input.position;
  if (SIZES.includes(input.size)) w.size = input.size;
  // When it was saved: an artist's own watermark and the account's, the newer one is used
  if (Number.isFinite(input.at) && input.at > 0) w.at = Math.round(input.at);
  const op = Number(input.opacity);
  if (op >= 0.3 && op <= 1) w.opacity = Math.round(op * 100) / 100;
  // "auto" = the artist's logo, else the account's; "account" = always the account's; or one file's URL
  if (input.logo === 'auto' || input.logo === 'account') w.logo = input.logo;
  else if (typeof input.logo === 'string' && BLOB_URL.test(input.logo)) w.logo = input.logo;
  // Text in one of the account's fonts: a fixed line, or the name of the artist on each clip
  const t = input.text;
  const source = t?.source === 'artist' ? 'artist' : 'custom';
  const value = t && String(t.value ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if ((value || source === 'artist') && typeof t.font === 'string' && BLOB_URL.test(t.font) && TEXT_FONT_FILE.test(new URL(t.font).pathname)) {
    w.text = { source, value: value || '', font: t.font, ...(/^artist-[a-z0-9-]+(\+artist-[a-z0-9-]+){0,7}$/.test(String(t.pick || '')) && source === 'custom' ? { pick: t.pick } : {}), position: TEXT_POSITIONS.includes(t.position) ? t.position : 'br', color: t.color === 'black' ? 'black' : 'white', ...(['s', 'm', 'l', 'xl'].includes(t.size) ? { size: t.size } : {}), ...(t.off === true ? { off: true } : {}) };
    // A second, smaller line under the title (e.g. the genres), in a font of its own
    // …a fixed line, or each session's own name ("Session name")
    const sv = t.sub && String(t.sub.value ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const subSession = t.sub?.source === 'session';
    if ((sv || subSession) && typeof t.sub.font === 'string' && BLOB_URL.test(t.sub.font) && TEXT_FONT_FILE.test(new URL(t.sub.font).pathname)) w.text.sub = { value: sv || '', font: t.sub.font, ...(subSession ? { source: 'session' } : {}), ...(!subSession && /^[^<>|]{1,80}\|\d{4}-\d{2}-\d{2}$/.test(String(t.sub.pick || '')) ? { pick: t.sub.pick } : {}) };
  }
  return w;
}

export async function readWatermark(redis, slug) {
  try { return cleanWatermark(JSON.parse(await redis.get(watermarkKey(slug)) || '{}')); }
  catch { return { ...WATERMARK_DEFAULTS }; }
}
// An artist with access can set their own watermark (their name, their sessions, the account's logos):
// used on their clips instead of the account's. owner: artist-<slug>
export const artistWatermarkKey = (slug, owner) => `watermark_artist:${slug}:${owner}`;
export async function readArtistWatermark(redis, slug, owner) {
  try { const raw = await redis.get(artistWatermarkKey(slug, owner)); return raw ? cleanWatermark(JSON.parse(raw)) : null; } catch { return null; }
}

// The artist's own watermark or the account's: whichever was saved last (one saved before saving
// times were kept counts as the oldest)
export function newestWatermark(own, account) {
  if (!own) return account;
  if (!account) return own;
  return (account.at || 0) > (own.at || 0) ? account : own;
}

// The logo and text to stamp on an artist's clips, or null when watermarks are off or there is nothing to stamp.
// The set's name, then each B2B artist in it
const b2bNames = a => { const p = String(a || '').split(/\s+b\d+b\s+/i).map(x => x.trim()).filter(Boolean); return p.length > 1 ? [a, ...p] : [a]; };
export async function resolveWatermark(redis, slug, artist, date = null) {
  // The account's watermark: an artist it invited uses the venue's or label's, as set by them
  const w = await readWatermark(redis, slug);
  // Free plan: the local / assets™ mark goes on every clip, with the Brand Kit's watermark or on its own
  const house = await isFreePlan(redis, slug).catch(() => false);
  if (!w.enabled) return house ? { url: null, position: w.position, size: w.size, opacity: w.opacity, text: null, house } : null;

  const prefix = `brand/${slug}/`;
  const logos = [], anims = [];
  const fonts = new Set();
  let cursor;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const b of page.blobs) {
      const [owner, category] = b.pathname.slice(prefix.length).split('/');
      if (category === 'logos' && LOGO_FILE.test(b.pathname)) logos.push({ owner, url: b.url, at: new Date(b.uploadedAt).getTime() });
      // An animation is used only when picked by name (never as the account's default logo)
      if (category === 'animations' && /\.gif$/i.test(b.pathname)) anims.push(b.url);
      if (category === 'fonts') fonts.add(b.url);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  logos.sort((a, b) => b.at - a.at);

  let url = null;
  if (w.logo.startsWith('https://')) url = logos.find(l => l.url === w.logo)?.url || anims.find(u => u === w.logo) || null;
  // A B2B set ("A B2B B"): its own folder, else the first of its artists with a logo
  if (!url && w.logo === 'auto' && artist) for (const n of b2bNames(artist)) { url = logos.find(l => l.owner === 'artist-' + slugify(n))?.url || null; if (url) break; }
  if (!url) url = logos.find(l => l.owner === 'venue')?.url || null;
  // Only a font still in this account's brand kit
  let text = w.text && !w.text.off && fonts.has(w.text.font) ? w.text : null;   // text switched off: logo only
  if (text?.sub && !fonts.has(text.sub.font)) text = { ...text, sub: undefined };
  // "Session name": the session's own name (Edit session), else no subtitle on that session
  if (text?.sub?.source === 'session') {
    let title = '';
    if (artist && date) { try { title = JSON.parse(await redis.hGet(`session_meta:${slug}`, `${String(artist).toUpperCase().trim()}|${date}`) || '{}').title || ''; } catch {} }
    text = { ...text, sub: title ? { ...text.sub, value: title } : undefined };
  }
  // One artist (or a B2B pair) chosen as the title, on a B2B set they play in: the set's full name, "A B2B B"
  if (text?.source === 'custom' && text.pick && artist && b2bNames(artist).length > 2) {
    const mine = text.pick.split('+').map(k => k.slice(7)), parts = b2bNames(artist).slice(1).map(n => slugify(n));
    if (mine.some(k => parts.includes(k))) text = { ...text, value: String(artist).toUpperCase().trim() };
  }
  // "Artist name": each session's own artist
  if (text?.source === 'artist') text = artist ? { ...text, value: String(artist).toUpperCase().trim() } : null;
  if (text && !text.value) text = null;
  if (!url && !text && !house) return null;
  return { url, position: w.position, size: w.size, opacity: w.opacity, text, ...(house ? { house } : {}) };
}
