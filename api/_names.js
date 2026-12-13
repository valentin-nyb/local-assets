import { getVenuesConfig, MEMBERS_KEY, sameArtist, accountLogins, refreshRegistry, markVenuesChanged } from './_venues.js';

// An account's name is its own (brand_org_name). Other accounts keep copies of it: the folder it's linked into in
// their Brand Kit (brand_owner_names) and the venue or label typed on a session (session_meta). A rename rewrites
// every copy to the new name (no old name is kept anywhere), and linked folders are read through the current name.

const LINKED = 'la_linked';                 // "<account>|<owner>" → the account linked into that folder
export const nameSlug = name => String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

async function currentNames(r, slugs) {
  if (!slugs.length) return [];
  const names = await r.mGet(slugs.map(s => `brand_org_name:${s}`)), cfg = getVenuesConfig();
  return slugs.map((s, i) => String(names[i] || cfg[s]?.name || '').trim());
}

// The venues and record labels linked into an account's folders, each by its current name: { owner: name }.
// Only venue and label folders: an artist's name is also the name their recordings are filed under
export async function linkedOrgNames(r, slug) {
  const pairs = Object.entries(await r.hGetAll(LINKED) || {})
    .map(([k, to]) => [k.slice(slug.length + 1), to, k.startsWith(slug + '|')])
    .filter(([owner, to, mine]) => mine && /^(venue|label)-/.test(owner) && to && !to.startsWith('person:'));
  const names = await currentNames(r, pairs.map(p => p[1]));
  const out = {};
  pairs.forEach(([owner], i) => { if (names[i]) out[owner] = names[i]; });
  return out;
}

// A venue or label name saved as text (on a session) → the account's current name, when it's one of the linked
// folders (by the folder's saved name or the name it was linked under)
export async function nameResolver(r, slug) {
  const [linked, saved] = await Promise.all([linkedOrgNames(r, slug), r.hGetAll(`brand_owner_names:${slug}`).catch(() => ({}))]);
  const bySlug = {};
  for (const [owner, name] of Object.entries(linked)) {
    bySlug[owner.replace(/^[a-z]+-/, '')] = name;
    if (saved?.[owner]) bySlug[nameSlug(saved[owner])] = name;
  }
  return text => {
    const now = text && bySlug[nameSlug(text)];
    // Kept as typed when it's the same name (just written differently)
    return now && nameSlug(now) !== nameSlug(text) ? now : text;
  };
}

// Every session's venue or label saved as `oldName` (in any account) → `newName`
export async function renameSessionCopies(r, oldName, newName) {
  const was = nameSlug(oldName);
  if (!was || was === nameSlug(newName)) return 0;
  let n = 0;
  for await (const keys of r.scanIterator({ MATCH: 'session_meta:*', COUNT: 200 })) {
    for (const key of [].concat(keys)) {
      for (const [field, v] of Object.entries(await r.hGetAll(key) || {})) {
        let m; try { m = JSON.parse(v); } catch { continue; }
        if (!m) continue;
        let hit = false;
        if (m.venue && nameSlug(m.venue) === was) { m.venue = newName; hit = true; }
        if (m.label && nameSlug(m.label) === was) { m.label = newName; hit = true; }
        if (hit) { await r.hSet(key, field, JSON.stringify(m)); n++; }
      }
    }
  }
  return n;
}

// An account renamed (Profile, Brand Kit, Accounts): every Brand Kit folder it's linked into and every session
// that names it take the new name; the old one isn't kept
export async function propagateRename(r, slug, oldName, newName) {
  const was = nameSlug(oldName), now = nameSlug(newName);
  if (!now) return;
  let n = 0, s = 0;
  if (was !== now) {
  for (const [k, to] of Object.entries(await r.hGetAll(LINKED) || {})) {
    const [acct, owner] = k.split('|');
    if (to !== slug || !/^(venue|label)-/.test(owner || '')) continue;
    if (await r.hGet(`brand_owner_names:${acct}`, owner)) { await r.hSet(`brand_owner_names:${acct}`, owner, newName); n++; }
  }
  s = await renameSessionCopies(r, oldName, newName).catch(e => { console.error('[names] sessions', e.message); return 0; });
  }
  // An artist's own account (on every save, so a place still showing another name is brought in line): the venues and labels it plays for know it as one of their artists
  const cfg = getVenuesConfig()[slug] || {};
  const type = (await r.get(`brand_org_type:${slug}`)) || cfg.type || '';
  const a = type === 'artist' ? await renameArtistAccount(r, slug, cfg, oldName, newName).catch(e => { console.error('[names] artist', e.message); return 0; }) : 0;
  console.log('[names] renamed', slug, JSON.stringify(oldName), '→', JSON.stringify(newName), n, 'linked folders,', s, 'sessions,', a, 'artist places');
}

// An invited artist renamed on their Profile: every venue and label that invited them (their access and their
// folder in that Brand Kit) and their own kit take the new name; the old one isn't kept.
// Their sets are matched to them by name, so sets filed under the old name aren't theirs any more.
export async function renameArtistMember(r, email, oldName, newName, kit) {
  const name = String(newName).toUpperCase();
  const mem = JSON.parse(await r.hGet(MEMBERS_KEY, email) || '[]');
  const mine = mem.filter(m => /^artist-/.test(m.owner || '') && sameArtist(m.name, oldName));
  // Another artist in one of those accounts already goes by it
  for (const m of mine) {
    const taken = Object.entries(await r.hGetAll(`brand_owner_names:${m.slug}`) || {}).find(([o, n]) => o !== m.owner && /^artist-/.test(o) && sameArtist(n, name));
    if (taken) return { status: 409, error: name + ' is already an artist there: pick another name' };
  }
  for (const m of mine) {
    m.name = name;
    if (await r.hGet(`brand_owner_names:${m.slug}`, m.owner)) await r.hSet(`brand_owner_names:${m.slug}`, m.owner, name);
  }
  if (mine.length) await r.hSet(MEMBERS_KEY, email, JSON.stringify(mem));
  if (kit && await r.hGet(`brand_owner_names:${kit.slug}`, kit.owner)) await r.hSet(`brand_owner_names:${kit.slug}`, kit.owner, name);
  await markVenuesChanged(r);   // the new name in every running copy's lists
  console.log('[names] artist renamed', email, JSON.stringify(oldName), '→', JSON.stringify(name), mine.length, 'accounts');
  return { name };
}

// An artist account renamed: its folder in every venue and label it's linked into (by the account, or by its
// login's own @username) and the access its logins have there take the new name
async function renameArtistAccount(r, slug, cfg, oldName, newName) {
  const name = String(newName).toUpperCase();
  const emails = accountLogins(slug, { slug, ...cfg }).filter(l => !l.added).map(l => String(l.email).toLowerCase());
  const me = new Set([slug, ...emails.map(e => 'person:' + e)]);
  let n = 0;
  const places = new Set();   // "<account>|<folder>" linked to this artist
  for (const [k, to] of Object.entries(await r.hGetAll(LINKED) || {})) {
    const [acct, owner] = k.split('|');
    if (!me.has(to) || !/^artist-/.test(owner || '')) continue;
    places.add(k);
    const was = await r.hGet(`brand_owner_names:${acct}`, owner);
    if (was && was !== name) { await r.hSet(`brand_owner_names:${acct}`, owner, name); n++; }
  }
  for (const email of emails) {
    const mem = JSON.parse(await r.hGet(MEMBERS_KEY, email) || '[]');
    let hit = false;
    for (const m of mem) if (/^artist-/.test(m.owner || '') && m.slug !== slug && m.name !== name && (places.has(m.slug + '|' + m.owner) || sameArtist(m.name, oldName))) {
      m.name = name; hit = true; n++;
      const was = await r.hGet(`brand_owner_names:${m.slug}`, m.owner);
      if (was && was !== name) await r.hSet(`brand_owner_names:${m.slug}`, m.owner, name);
    }
    if (hit) await r.hSet(MEMBERS_KEY, email, JSON.stringify(mem));
  }
  if (n) await refreshRegistry(r).catch(() => {});
  return n;
}
