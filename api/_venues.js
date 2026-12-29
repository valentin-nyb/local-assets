import { personSlug } from './_kits.js';
import crypto from 'crypto';
import JSON5 from 'json5';
import { redisClient } from './_redis.js';

// ── Client accounts created by sign-ups (Redis "la_venues"), alongside VENUES_CONFIG ──
// Each entry: { name, emails, type, plan, status: 'pending'|'active', mux: <encrypted "id:secret">,
//   muxWebhook: <encrypted signing secret of the environment's webhook> }.
// Read into a cache when a function starts and refreshed in the background, so lookups stay synchronous.
const REGISTRY_KEY = 'la_venues';
let _registry = {}, _registryAt = 0, _registryLoading = null, _deleted = new Set(), _members = {}, _artistsOf = {}, _labelArtists = {}, _logins = {}, _roles = {}, _edits = {};
// Sign-ins ended with Log out (session id → when), so their tokens stop working before they expire
export const SIGNED_OUT_KEY = 'la_signed_out';
let _signedOut = new Set();
// Artists given access by a venue or record label (Brand Kit → Give access): email → [{ slug, owner, name }].
// They sign in to that account but only see their own sets and Brand Kit folder (see memberAllowed).
export const MEMBERS_KEY = 'la_artist_members';
// People added to a whole account by local / assets (Accounts → Logins), beside the emails it was set up with:
// slug → JSON [emails]. They sign in like the account's own emails.
export const LOGINS_KEY = 'la_logins';
// What each of those people can do (Team → Team members): slug → JSON { email: 'viewer' | 'owner' }. A Viewer only
// opens and downloads (see viewerAllowed), an Owner runs everything as the account's own emails do; anyone not
// listed is an Admin (everything but Billing)
export const ROLES_KEY = 'la_login_roles';
// Changes made in Accounts (slug → JSON { name, removed: [setup emails taken off in Logins] }), laid over
// the account's setup, VENUES_CONFIG included
export const EDITS_KEY = 'la_account_edits';
// The platform's own secret (sign-ins, encrypted tokens, media links). Production never falls back to the
// development one: without LOCAL_ASSETS_API_KEY it stops, rather than sign with a key anyone can read here.
export const appSecret = () => {
  const k = process.env.LOCAL_ASSETS_API_KEY;
  if (k) return k;
  if (process.env.VERCEL) throw new Error('LOCAL_ASSETS_API_KEY is not set');   // production and previews alike
  return 'dev-secret-change-me';
};
const encKey = () => crypto.createHash('sha256').update(appSecret()).digest();
export function sealSecret(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64url')).join('.');
}
export function openSecret(sealed) {
  try {
    const [iv, tag, data] = String(sealed).split('.').map(x => Buffer.from(x, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return ''; }
}
// Something in the accounts changed (a sign-up, a rename, access given or taken back, an artist or label added):
// the stamp moves on, and every running copy of the site reloads the accounts the next time it looks (a few seconds)
export const VENUES_VER_KEY = 'la_venues_ver';
export async function markVenuesChanged(redis) { await redis.incr(VENUES_VER_KEY).catch(() => {}); }
let _ver = null, _fullAt = 0;
const FULL_MS = 5 * 60e3;   // and in full every 5 minutes anyway
// After a change: marks it for every running copy, then reloads here straight away
export async function refreshRegistry(redis = null) { return loadRegistry(redis, true); }
// What sign-ins depend on (deleted accounts, ended sign-ins, logins and their roles) and the stamp are read every
// time: a few small reads. Every account's setup, artists and labels (three reads per account, so 1,500 with 500
// clients) only when the stamp moved, or after 5 minutes.
async function loadRegistry(redis = null, changed = false) {
  const own = !redis;
  try {
    if (own) { redis = redisClient(); await redis.connect(); }
    if (changed) await markVenuesChanged(redis);
    const [ver, deleted, logins, roles, out2] = await Promise.all([
      redis.get(VENUES_VER_KEY).catch(() => null),
      redis.sMembers('la_deleted').catch(() => []),   // accounts deleted by the admin
      redis.hGetAll(LOGINS_KEY).catch(() => ({})),
      redis.hGetAll(ROLES_KEY).catch(() => ({})),
      redis.hGetAll(SIGNED_OUT_KEY).catch(() => ({})),
    ]);
    _deleted = new Set(deleted || []);
    _logins = Object.fromEntries(Object.entries(logins || {}).map(([k, v]) => { try { return [k, JSON.parse(v).map(e => String(e).toLowerCase().trim())]; } catch { return [k, []]; } }));
    _roles = Object.fromEntries(Object.entries(roles || {}).map(([k, v]) => { try { return [k, JSON.parse(v) || {}]; } catch { return [k, {}]; } }));
    // Ended sign-ins, kept until their last token has expired (tokens last an hour)
    const stale = Object.keys(out2 || {}).filter(k => Date.now() - Number(out2[k]) > 2 * 3_600_000);
    if (stale.length) await redis.hDel(SIGNED_OUT_KEY, stale).catch(() => {});
    _signedOut = new Set(Object.keys(out2 || {}).filter(k => !stale.includes(k)));
    if (!changed && ver === _ver && Date.now() - _fullAt < FULL_MS) { _registryAt = Date.now(); return _registry; }
    const raw = await redis.hGetAll(REGISTRY_KEY);
    const out = {};
    for (const [slug, v] of Object.entries(raw || {})) {
      try {
        const o = JSON.parse(v);
        const [id, secret] = o.mux ? openSecret(o.mux).split(':') : [];
        out[slug] = { ...o, mux: undefined, muxWebhook: undefined, mux_token_id: id || '', mux_token_secret: secret || '', mux_webhook_secret: o.muxWebhook ? openSecret(o.muxWebhook) : '' };
      } catch {}
    }
    _edits = Object.fromEntries(Object.entries(await redis.hGetAll(EDITS_KEY).catch(() => ({})) || {}).map(([k, v]) => { try { const o = JSON.parse(v); return [k, { ...(o.name ? { name: String(o.name) } : {}), ...(Array.isArray(o.removed) && o.removed.length ? { removed: o.removed.map(e => String(e).toLowerCase().trim()) } : {}) }]; } catch { return [k, {}]; } }));
    _members = Object.fromEntries(Object.entries(await redis.hGetAll(MEMBERS_KEY).catch(() => ({})) || {}).map(([e, v]) => { try { return [e, JSON.parse(v)]; } catch { return [e, []]; } }));
    _registry = out; _registryAt = Date.now(); _ver = ver; _fullAt = Date.now();
    // Each account's artists (its artist logins and Brand Kit artist folders), for the admin's account menu
    const artists = {};
    const add = (slug, owner, name) => { if (!owner || !name) return; const l = artists[slug] || (artists[slug] = []); if (!l.some(a => a.owner === owner)) l.push({ owner, name: String(name).toUpperCase() }); };
    for (const list of Object.values(_members)) for (const m of list || []) if (!String(m.owner || '').startsWith('label-')) add(m.slug, m.owner, m.name);
    const slugs = Object.keys(getVenuesConfig());
    const names = await Promise.all(slugs.map(s => redis.hGetAll(`brand_owner_names:${s}`).catch(() => ({}))));
    // …and its record labels (Brand Kit label folders): opened as the label, it shows that label's artists' sets
    slugs.forEach((s, i) => { for (const [k, v] of Object.entries(names[i] || {})) if (/^(artist|label)-/.test(k)) add(s, k, v); });
    // Each record label's artists (Brand Kit: an artist added to the label, or the artist a label was filed under),
    // for someone with the label's access: they see those artists' sets
    const [toLabel, underArtist] = await Promise.all([
      Promise.all(slugs.map(s => redis.hGetAll(`brand_artist_label:${s}`).catch(() => ({})))),
      Promise.all(slugs.map(s => redis.hGetAll(`brand_label_artist:${s}`).catch(() => ({})))),
    ]);
    const labelArtists = {};
    slugs.forEach((s, i) => {
      const nameOf = o => (names[i] || {})[o] || o.replace(/^artist-/, '').replace(/-/g, ' ').toUpperCase();
      const put = (label, artist) => { const m = labelArtists[s] || (labelArtists[s] = {}); const l = m[label] || (m[label] = []); const n = nameOf(artist); if (!l.includes(n)) l.push(n); };
      for (const [artist, label] of Object.entries(toLabel[i] || {})) if (/^label-/.test(label)) put(label, artist);
      for (const [label, artist] of Object.entries(underArtist[i] || {})) if (/^label-/.test(label) && /^artist-/.test(artist)) put(label, artist);
    });
    _labelArtists = labelArtists;
    for (const l of Object.values(artists)) l.sort((a, b) => a.name.localeCompare(b.name));
    _artistsOf = artists;
  } catch (e) { console.error('[_venues] registry:', e.message); }
  finally { if (own && redis) await redis.quit().catch(() => {}); }
  return _registry;
}
// Webhook signing secrets of the sign-ups' Mux environments (so their events are accepted with no env var)
export function registryWebhookSecrets() {
  return Object.entries(_registry).filter(([slug]) => !_deleted.has(slug)).map(([, v]) => v.mux_webhook_secret).filter(Boolean);
}
// The accounts whose environment signs its events with this secret (its own in the registry, or
// <ACCOUNT>_MUX_WEBHOOK_SECRET), in account order; none for the shared MUX_WEBHOOK_SECRET
export function accountsOfWebhookSecret(secret) {
  if (!secret) return [];
  return Object.keys(getVenuesConfig()).filter(slug => {
    if (_registry[slug]?.mux_webhook_secret === secret) return true;
    const k = venueEnvKey(slug);
    return [k, k.replace(/_TEAM$/, ''), k.replace(/_TEAM$/, '') + '_TEAM'].some(n => (process.env[n + '_MUX_WEBHOOK_SECRET'] || '').trim() === secret);
  });
}
export async function readRegistryRaw(redis) {
  const raw = await redis.hGetAll(REGISTRY_KEY);
  return Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => { try { return [k, JSON.parse(v)]; } catch { return [k, null]; } }).filter(([, v]) => v));
}
export async function saveRegistryEntry(redis, slug, entry) {
  await redis.hSet(REGISTRY_KEY, slug, JSON.stringify(entry));
  await refreshRegistry(redis);
}
if ((process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL)) await loadRegistry();
// Re-reads sign-ups and deleted accounts when the cached copy is older than a few seconds, so an
// account the admin deletes disappears from every list straight away, not after the 60 s refresh
export async function freshVenues(maxAgeMs = 5000) {
  if ((process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) && Date.now() - _registryAt > maxAgeMs) await (_registryLoading || loadRegistry());
}


// ── VENUES_CONFIG helpers ─────────────────────────────────────────────────────

export function getVenuesConfig() {
  if (Date.now() - _registryAt > 60_000 && !_registryLoading && (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL)) {
    _registryLoading = loadRegistry().finally(() => { _registryLoading = null; });
  }
  // Configured venues win over sign-ups with the same slug
  const all = { ..._registry, ...readEnvConfig() };
  for (const slug of _deleted) delete all[slug];
  for (const [slug, e] of Object.entries(_edits)) {
    if (!all[slug]) continue;
    all[slug] = { ...all[slug], ...(e.name ? { name: e.name } : {}) };
    if (e.removed) all[slug].emails = venueEmails(all[slug]).filter(x => !e.removed.includes(x));
  }
  return all;
}

function readEnvConfig() {
  const raw = process.env.VENUES_CONFIG || '{}';

  // 1. Direct parse
  try { return JSON.parse(raw); } catch (e1) {
    // 2. Escape bare + before parsing (Vercel may leave + unencoded, breaking JSON strings)
    try { return JSON.parse(raw.replace(/\+/g, '%2B')); } catch (e2) {
      // 3. Full URL-decode then parse
      try { return JSON.parse(decodeURIComponent(raw)); } catch (e3) {
        // 4. Hand-edited JSON: missing commas between lines, trailing commas, curly quotes
        try {
          const fixed = repairJson(raw);
          const cfg = JSON5.parse(fixed);   // also unquoted keys, single quotes, comments
          if (!getVenuesConfig._warned) { getVenuesConfig._warned = true; console.warn('[_venues] VENUES_CONFIG had JSON mistakes (missing or extra commas); read it after repairing them. Fix the value in Vercel when convenient.'); }
          return cfg;
        } catch (e4) {
          console.error('[_venues] VENUES_CONFIG parse failed — raw:', e1.message, '| +escape:', e2.message, '| decoded:', e3.message, '| repaired:', e4.message);
          return {};
        }
      }
    }
  }
}

export function repairJson(raw) {
  return String(raw)
    .replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'")
    // whole-line // comments (not the // inside https:// values)
    .replace(/^[ \t]*\/\/.*$/gm, '')
    // a value or closing bracket at the end of a line, followed by a new key or object: add the comma
    .replace(/("|'|\d|true|false|null|\}|\])([ \t]*\r?\n\s*)(?=[^\s}\],:\/])/g, '$1,$2')
    // an email that lost a quote in a list: `, name@domain.com"` or `"name@domain.com ,` → quoted on both sides
    .replace(/([,\[]\s*)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})"/g, '$1"$2"')
    .replace(/"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(\s*[,\]])/g, '"$1"$2')
    // ...or both quotes
    .replace(/([,\[]\s*)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(\s*[,\]])/g, '$1"$2"$3')
    // a comma right before a closing bracket: remove it
    .replace(/,(\s*[}\]])/g, '$1')
    // closing brackets missing at the end (value cut short when pasted)
    .replace(/[\s\S]*/, closeBrackets);
}

function closeBrackets(text) {
  const stack = [];
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '{' || c === '[') stack.push(c === '{' ? '}' : ']');
    else if (c === '}' || c === ']') stack.pop();
  }
  return text.replace(/[\s,]*$/, '') + (quote || '') + stack.reverse().join('');
}

// Env-var key for a venue slug, e.g. "the-nest" → "THE_NEST"
function venueEnvKey(slug) {
  return slug ? slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_') : '';
}

// Login emails for a venue, from its `emails` array in VENUES_CONFIG. Entries are
// also split on commas/whitespace, so ["a@x.com, b@y.com"] counts as two emails.
// An account's sign-in emails: those it was set up with, and those added under Accounts → Logins (added: true)
export function accountLogins(slug, cfg) {
  const own = venueEmails(cfg || {});
  return own.map(email => ({ email, added: false })).concat((_logins[slug] || []).filter(e => !own.includes(e)).map(email => ({ email, added: true })));
}
// A login's role on an account (Team), the one place it's decided: every page, the Team list and every request
// go by this. 'owner': the account's own emails (always, whatever role was once kept for them), a local / assets
// admin, or a login made Owner; 'viewer': a login added as a Viewer; 'admin': any other added login. '' when the
// email can't sign in to the whole account. venue: { slug, ...cfg }
export function loginRole(venue, email) {
  const e = String(email || '').toLowerCase().trim();
  if (!venue || !e) return '';
  if (platformAdmins().includes(e) || venueEmails(venue).includes(e)) return 'owner';
  if (!(_logins[venue.slug] || []).includes(e)) return '';
  const kept = (_roles[venue.slug] || {})[e];
  return kept === 'viewer' || kept === 'owner' ? kept : 'admin';
}
function venueEmails(cfg) {
  const list = Array.isArray(cfg.emails) ? cfg.emails : typeof cfg.emails === 'string' ? [cfg.emails] : [];
  return list.flatMap(e => String(e).split(/[\s,;]+/))
    .map(e => e.toLowerCase().trim()).filter(Boolean);
}

// All venues whose `emails` contain the given email. VENUES_CONFIG is the only
// source of login access: an email that isn't listed in a venue cannot sign in.
// An email listed in several venues can open any of them.
// local / assets admins (PLATFORM_ADMINS, default info@local-assets.com) can open every venue.
export const platformAdmins = () => (process.env.PLATFORM_ADMINS || 'info@local-assets.com').split(/[\s,;]+/).map(e => e.toLowerCase().trim()).filter(Boolean);
export function findVenuesByEmail(email) {
  if (!email) return [];
  const lower = email.toLowerCase().trim();
  const admin = platformAdmins().includes(lower);
  const cfgs = getVenuesConfig();
  const full = Object.entries(cfgs)
    .filter(([slug, cfg]) => admin || venueEmails(cfg).includes(lower) || (_logins[slug] || []).includes(lower))
    .map(([slug, cfg]) => ({ slug, ...cfg }));
  // Accounts this email can open as one of their artists (full access to the same account wins)
  const asArtist = (_members[lower] || []).filter(m => cfgs[m.slug] && !full.some(v => v.slug === m.slug))
    .map(m => ({ slug: m.slug, ...cfgs[m.slug], member: memberOf(m.slug, m.owner, m.name) }));
  // An account's owners and admins can open it as one of its artists (to see what they see, and add for them), and
  // local / assets admins any client account: viewAs, so nothing personal (their @username) is changed there
  const adminAs = full.filter(v => !isAdminVenue(v) && v.type !== 'artist' && loginRole(v, lower) !== 'viewer')
    .flatMap(v => (_artistsOf[v.slug] || []).map(a => ({ ...v, member: { ...memberOf(v.slug, a.owner, a.name), viewAs: true } })));
  return full.concat(asArtist, adminAs);
}

// The venue to use for this email: `preferredSlug` if the email belongs to it,
// otherwise the first venue it is listed in. Null if it is listed in none.
// as: for an artist with access to several artists in one account, which of them (artist-<slug>)
export function findVenueByEmail(email, preferredSlug, as) {
  const venues = findVenuesByEmail(email);
  // A platform admin opens on the local / assets admin account unless another account was chosen
  const adminHome = platformAdmins().includes(String(email).toLowerCase().trim()) ? venues.find(v => isAdminVenue(v)) : null;
  const venue = (as && venues.find(v => v.slug === preferredSlug && v.member?.owner === as)) || venues.find(v => v.slug === preferredSlug) || adminHome || venues[0] || null;
  if (venue) console.log('[_venues] findVenueByEmail:', email, '→', venue.slug, venues.length > 1 ? `(1 of ${venues.length})` : '');
  else console.log('[_venues] findVenueByEmail: no match for', email, '| venue slugs:', Object.keys(getVenuesConfig()));
  return venue;
}

// Public list of the venues an email can open, for the venue switcher.
// The same list with each account's type (artist, venue, record label, management, or the admin account),
// from its Brand Kit, so the account menu can show the right icon
export async function venueChoicesTyped(email) {
  const list = venueChoices(email);
  if (!(process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) || !list.length) return list;
  const isAdmin = v => v.slug === (process.env.BILLING_ADMIN_VENUE || 'local-assets-admin') || /^local\s*[\/-]?\s*assets\b/i.test(String(v.name || '').trim());
  const redis = redisClient();
  try {
    await redis.connect();
    const brand = await redis.mGet(list.map(v => `brand_org_type:${v.slug}`));
    const acct = await redis.mGet(list.map(v => `account_type:${v.slug}`));
    const names = await redis.mGet(list.map(v => `brand_org_name:${v.slug}`));
    const cfg = getVenuesConfig();
    // A venue or label that invited them: its own name and icon (a venue, a record label)
    // Each account by the name it gave itself (Profile, Brand Kit); a venue or label that invited them, likewise.
    // Not the local / assets admin account: it keeps its own name (its Brand Kit name is only for its watermark tests)
    return list.map((v, i) => ({ ...v, ...((v.invited || !v.member) && !isAdmin(v) && names[i] ? { name: names[i] } : {}), type: isAdmin(v) ? 'admin' : v.member && !v.invited ? (/^label-/.test(v.as || '') ? 'label' : 'artist') : (brand[i] || acct[i] || cfg[v.slug]?.type || 'venue') }));
  } catch { return list; }
  finally { await redis.quit().catch(() => {}); }
}
export function venueChoices(email) {
  // The local / assets admin account first, then the clients A–Z
  const isAdmin = v => v.slug === (process.env.BILLING_ADMIN_VENUE || 'local-assets-admin') || /^local\s*[\/-]?\s*assets\b/i.test(String(v.name || '').trim());
  // An artist with access: one choice per venue or label that invited them, named as that account (the same account
  // can appear once for each of their artists). A local / assets admin's "view as" choices keep the artist's name,
  // as they sit under the account itself.
  const all = findVenuesByEmail(email), own = new Set(all.filter(v => !v.member).map(v => v.slug));
  return all.map(v => ({ slug: v.slug, name: v.member && own.has(v.slug) ? v.member.name : (v.name || v.slug), ...(v.member ? { member: v.member.name, as: v.member.owner, ...(own.has(v.slug) ? {} : { invited: true }) } : {}) }))
    .sort((a, b) => (isAdmin(b) - isAdmin(a)) || a.name.localeCompare(b.name));
}

// Returns a Basic auth string using ONLY venue-specific credentials.
// NEVER falls back to global env vars — if a venue has no explicit Mux creds, returns null.
// This enforces strict per-venue isolation: a client can only ever see their own assets.
export function getMuxAuthForVenue(venue) {
  const envKey = venueEnvKey(venue?.slug);
  // Env names with or without "_TEAM" (AMONGST_FEW_… or AMONGST_FEW_TEAM_…), so a key pair added
  // under either spelling is used together, never mixed with older keys from VENUES_CONFIG
  const keys = envKey ? [...new Set([envKey, envKey.replace(/_TEAM$/, ''), envKey.replace(/_TEAM$/, '') + '_TEAM'])] : [];
  const envId = keys.map(k => process.env[`${k}_MUX_TOKEN_ID`]).find(Boolean);
  const envSecret = keys.map(k => process.env[`${k}_MUX_TOKEN_SECRET`]).find(Boolean);
  const fromEnv = envId && envSecret;
  // Keys set on the account, else ready storage given to it in Billing (kept sealed in the registry)
  const reg = venue?.slug ? _registry[venue.slug] : null;
  const id = (fromEnv ? envId : venue?.mux_token_id || reg?.mux_token_id || '').trim();
  const secret = (fromEnv ? envSecret : venue?.mux_token_secret || reg?.mux_token_secret || '').trim();
  if (!id || !secret) return null;
  return 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64');
}

// ── Signed web-session token (HMAC-SHA256, 1-hour TTL, renewed by open pages) ────────────────────────

const getSecret = appSecret;

// A camera slot's pass for sending its live picture (api/camera-frame.js): given to the a™ app when it
// links a camera, valid only for that slot
export function framePass(slug, camId) {
  return crypto.createHmac('sha256', getSecret()).update(`frame|${slug}|${camId}`).digest('base64url');
}

// sid: one sign-in, kept through its renewals and account switches, so Log out can end it on the server
export function signWebToken(email, venueSlug, as, sid) {
  const payload = { email, venueSlug, ...(as ? { as } : {}), sid: sid || crypto.randomBytes(12).toString('base64url'), exp: Date.now() + 3_600_000 };
  const data    = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig     = crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyWebToken(token) {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const data = token.slice(0, dot);
  const sig  = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');
  try {
    if (sig.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch(_) { return null; }
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch(_) { return null; }
}

// ── Request helper ────────────────────────────────────────────────────────────
// The user is identified ONLY by the signed webToken (Authorization: Bearer …).
// Its venueSlug picks which of the user's venues is open; access is re-checked
// against VENUES_CONFIG on every request. Mux credentials come only from that venue.

// The local / assets admin account (not a client)
export function isAdminVenue(v) {
  return !!v && (v.slug === (process.env.BILLING_ADMIN_VENUE || 'local-assets-admin') || /^local\s*[\/-]?\s*assets\b/i.test(String(v.name || '').trim()));
}

export function getWebSessionAuth(req) {
  const raw   = (req.headers.authorization || req.headers['x-la-token'] || '').trim();
  const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : raw;
  const payload = token ? verifyWebToken(token) : null;
  const email = payload?.email ? payload.email.toLowerCase().trim() : null;

  if (!email) {
    console.log('[_venues] getWebSessionAuth: no valid session token');
    return null;
  }
  if (payload.sid && _signedOut.has(payload.sid)) {
    console.log('[_venues] getWebSessionAuth: signed out');
    return null;
  }

  let venue = findVenueByEmail(email, payload.venueSlug, payload.as);
  // A local / assets admin on the admin account acts on one client's account for this request
  // (X-LA-Venue), e.g. watermarking a clip shown in the combined Distribution History
  const asVenue = String(req.headers['x-la-venue'] || '').trim();
  if (asVenue && platformAdmins().includes(email) && isAdminVenue(venue)) {
    const cfg = getVenuesConfig()[asVenue];
    if (cfg) venue = { slug: asVenue, ...cfg, actingAdmin: true };
  }
  // An artist's (or label's) own account acting in a venue or label that invited them, for this request: a set of
  // theirs shown in their own Distribution History (api/list-assets.js). As that artist there, with their access only.
  else if (asVenue && venue && !venue.member && asVenue !== venue.slug) {
    const there = findVenuesByEmail(email).find(v => v.slug === asVenue && v.member);
    if (there) venue = there;
  }
  const muxAuth = getMuxAuthForVenue(venue); // null if no venue-specific creds
  // An artist with access to a venue's or label's account reaches only what memberAllowed lets through
  const member = venue?.member || null;
  if (member && !memberAllowed(req)) {
    console.log('[_venues] artist access: not allowed', email, req.method, String(req.url || '').split('?')[0]);
    return null;
  }

  // A team member with a Viewer seat opens and downloads, and changes nothing
  const seat = member ? '' : venue?.actingAdmin ? 'owner' : loginRole(venue, email) || 'owner';
  const viewer = seat === 'viewer';
  if (viewer && !viewerAllowed(req)) {
    console.log('[_venues] Viewer seat: not allowed', email, req.method, String(req.url || '').split('?')[0]);
    return null;
  }

  // Their role on the account (Team): an owner (its own emails, a login made Owner, a local / assets admin) runs
  // everything, Billing included; an admin everything but Billing; a viewer opens and downloads
  const role = seat;
  return { email, venueSlug: venue?.slug || '', venue, muxAuth, member, viewer, role, sid: payload.sid || '' };
}

// Log out: this sign-in's tokens are refused from now on (here at once, elsewhere within a minute)
export async function endSignIn(redis, sid) {
  if (!sid) return;
  await redis.hSet(SIGNED_OUT_KEY, sid, String(Date.now()));
  _signedOut.add(sid);
}
export async function signInEnded(redis, sid) {
  return !!sid && (_signedOut.has(sid) || !!(await redis.hGet(SIGNED_OUT_KEY, sid).catch(() => null)));
}

// What an artist with access can reach: their sets, clips and downloads (Overview), the calendar, and Brand Kit
// (their own folder; api/brand.js checks the rest). Everything else (cameras, uploads, billing) is refused.
const MEMBER_GET = ['list-assets', 'asset', 'download', 'session-meta', 'next-event', 'cameras', 'brand',
  'peak-moment', 'vertical-clips', 'system-health', 'client-profile', 'venue-contacts',
  'youtube-auth', 'soundcloud-auth', 'youtube-revenue', 'soundcloud-revenue', 'prefs'];   // their own channels (platformSlug); prefs: their own accent colour
const MEMBER_POST = ['brand', 'media', 'switch-venue', 'peak-moment', 'push-token', 'upload-thumbnail', 'watermark-clips',
  'youtube-upload', 'soundcloud-upload', 'disconnect', 'create-checkout', 'session-meta', 'prefs',
  'get-upload-url', 'pipeline-trigger'];   // a record label: its artists' sets only (labelUploads)   // prefs: their own accent colour (kept with their login, ui_prefs:<email>)
    // session-meta: it refuses artists (only an admin viewing as one moves the banner)   // create-checkout: a plan of their own (Billing)   // their own sets (memberOwnsPlayback), to their own channels   // thumbnails: their own sets only; watermark-clips: Export GIF and their own animations (it checks)
export function memberAllowed(req) {
  const u = new URL(String(req.url || '/'), 'https://x');
  const name = u.pathname.replace(/^\/api\//, '').replace(/\/$/, '');
  if (req.method === 'GET' || req.method === 'HEAD') return MEMBER_GET.includes(name) || (name === 'billing' && u.searchParams.has('status'));
  return MEMBER_POST.includes(name);
}
// What a Viewer seat can reach: everything to look at and download, but not billing; and to send, only
// its own sign-in, links to open or download files (media) and, in Brand Kit, its own @username (api/brand.js)
export function viewerAllowed(req) {
  const u = new URL(String(req.url || '/'), 'https://x');
  const name = u.pathname.replace(/^\/api\//, '').replace(/\/$/, '');
  if (req.method === 'GET' || req.method === 'HEAD') return !['billing', 'admin-accounts', 'mux-accounts'].includes(name) || (name === 'billing' && u.searchParams.has('status'));
  return ['brand', 'media', 'switch-venue', 'push-token', 'prefs'].includes(name);   // prefs: their own accent colour
}
// The artist of a recording, clip or thumbnail, from its label (passthrough): JSON { artist } or "ARTIST // …"
// Whose YouTube and SoundCloud a sign-in uses: the account's, or an invited artist's (or label's) own, the same in
// every venue and label that invited them (p-… from their email, as their own Brand Kit; api/_kits.js)
export const platformSlug = session => session?.member ? personSlug(session.email) : (session?.venueSlug || '');
// Whether an invited artist's set: the asset behind a playback ID, theirs (a record label: one of its artists')
export async function memberOwnsPlayback(session, playbackId) {
  if (!session?.member) return true;
  const r = await fetch('https://api.mux.com/video/v1/playback-ids/' + encodeURIComponent(playbackId), { headers: { Authorization: session.muxAuth }, signal: AbortSignal.timeout(10000) });
  const id = r.ok ? (await r.json()).data?.object?.id : null;
  if (!id) return false;
  const a = await fetch('https://api.mux.com/video/v1/assets/' + id, { headers: { Authorization: session.muxAuth }, signal: AbortSignal.timeout(10000) });
  return a.ok ? memberSees(session.member, artistOf((await a.json()).data)) : false;
}
export function artistOf(a) {
  const pt = String(a?.passthrough || '').trim();
  try { const o = JSON.parse(pt); if (o && o.artist) return String(o.artist).toUpperCase().trim(); } catch {}
  return pt.split(' // ')[0].toUpperCase().trim();
}
// Someone with access: an artist (owner artist-…) sees their own sets; a record label (owner label-…) sees the sets
// of every artist in it (artists: their names)
function memberOf(slug, owner, name) {
  return String(owner || '').startsWith('label-') ? { owner, name, artists: (_labelArtists[slug] || {})[owner] || [] } : { owner, name };
}
// A record label with access (or the account opened as one of its labels) uploads its artists' sets, and names
// them (Upload Asset): only artists in that label. Anyone else with access doesn't upload.
export function labelUploads(member, artist) {
  return !!member && Array.isArray(member.artists) && !!artist && memberSees(member, artist);
}
// Whether someone with access sees this artist's sets
// A B2B set ("A B2B B", "A B3B B B3B C", from Camera Control or the calendar) is each of its artists' set
export const b2bArtists = artist => { const all = String(artist || '').split(/\s+b\d+b\s+/i).map(s => s.trim()).filter(Boolean); return all.length > 1 ? [artist, ...all] : [artist]; };
export function memberSees(member, artist) {
  if (!member) return true;
  const who = b2bArtists(artist);
  return Array.isArray(member.artists) ? member.artists.some(a => who.some(w => sameArtist(w, a))) : who.some(w => sameArtist(w, member.name));
}
export const sameArtist = (a, b) => String(a || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '') === String(b || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
