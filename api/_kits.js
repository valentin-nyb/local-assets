// One Brand Kit per artist (or record label), shown in every account it's linked to: the venues and labels see
// the same files, never copies, and only the artist changes them.
//   An artist with their own account: that account's own kit (brand/<their account>/venue/).
//   An invited artist without one: a kit of their own, brand/<p-…>/artist-self/ (p-… from their email), kept
//   while they belong to at least one venue or label (or until they upgrade; see api/_orphans.js).
// A venue's or label's folder for an artist (brand/<account>/artist-…/) is linked to that kit once the artist is
// on local / assets™ with it: linked by @username (la_linked), or given access by email (artist_access).
import crypto from 'crypto';

export const personSlug = email => 'p-' + crypto.createHash('sha1').update(String(email || '').toLowerCase().trim()).digest('hex').slice(0, 16);
const kindOf = owner => String(owner || '').startsWith('label-') ? 'label' : 'artist';

// The kit a folder of this account shows: { slug, owner, email? } or null (the account's own folder, as before)
export async function homeOf(redis, slug, owner) {
  if (!slug || !/^(artist|label)-/.test(String(owner || ''))) return null;
  const linked = await redis.hGet('la_linked', slug + '|' + owner);
  if (linked && !linked.startsWith('person:')) return { slug: linked, owner: 'venue' };
  let email = linked ? linked.slice(7) : '';
  if (!email) { try { email = JSON.parse(await redis.hGet(`artist_access:${slug}`, owner) || '[]')[0] || ''; } catch {} }
  if (!email) return null;
  // Since moved into an account of their own (adoptKit): that account's kit
  const adopted = await redis.hGet('la_adopted', email.toLowerCase());
  if (adopted) return { slug: adopted, owner: 'venue' };
  return { slug: personSlug(email), owner: kindOf(owner) + '-self', email: email.toLowerCase() };
}

// Every linked folder of an account: owner → its kit
export async function homesOf(redis, slug) {
  const [linked, access] = await Promise.all([redis.hGetAll('la_linked'), redis.hGetAll(`artist_access:${slug}`)]);
  const owners = new Set(Object.keys(access || {}));
  for (const k of Object.keys(linked || {})) if (k.startsWith(slug + '|')) owners.add(k.slice(slug.length + 1));
  const out = {};
  for (const o of owners) { const h = await homeOf(redis, slug, o); if (h) out[o] = h; }
  return out;
}

// Whether brand/<kitSlug>/<kitOwner>/… is a kit linked into one of these accounts (who may then open its files).
// Kept a minute per server, as the media proxy asks for every picture.
const _seen = new Map();
export async function kitSharedInto(redis, kitSlug, kitOwner, slugs) {
  const want = kitSlug + '/' + kitOwner;
  for (const s of slugs) {
    let hit = _seen.get(s);
    if (!hit || Date.now() - hit.at > 60e3) {
      hit = { at: Date.now(), kits: new Set(Object.values(await homesOf(redis, s)).map(h => h.slug + '/' + h.owner)) };
      _seen.set(s, hit);
    }
    if (hit.kits.has(want)) return true;
  }
  return false;
}

// The venues and record labels an account works with: the ones that linked it (or this login) into an artist folder,
// and the ones that gave this login access. An artist's own account shows their Brand Kits (api/brand.js) and may
// open their files (api/media.js). Kept a minute per server.
const _works = new Map();
export async function worksWith(redis, slug, email) {
  email = String(email || '').toLowerCase().trim();
  const k = slug + '|' + email, hit = _works.get(k);
  if (hit && Date.now() - hit.at < 60e3) return hit.list;
  const me = new Set([slug, ...(email ? ['person:' + email] : [])]), out = new Set();
  for (const [key, v] of Object.entries(await redis.hGetAll('la_linked') || {})) if (me.has(v)) out.add(key.split('|')[0]);
  if (email) { try { for (const m of JSON.parse(await redis.hGet('la_artist_members', email) || '[]')) if (m?.slug) out.add(m.slug); } catch {} }
  out.delete(slug);
  const list = [...out];
  _works.set(k, { at: Date.now(), list });
  return list;
}
