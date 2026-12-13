// @usernames and link requests of an account that is being deleted (api/brand.js keeps them): its @username is
// freed, requests to or from it are withdrawn on both sides, and links into or out of it end. Without this a
// deleted account's @username stays taken forever, and an invite to the email that signed it up goes nowhere.
// A record label or venue folder in an account, gone from its lists (as Brand Kit's delete does, without its files):
// its saved name, picture, profile and where it was filed, and kept hidden
export async function forgetFolder(redis, acct, owner) {
  await Promise.all([
    redis.hDel(`brand_owner_names:${acct}`, owner), redis.hDel(`brand_owner_photo:${acct}`, owner),
    redis.hDel(`brand_label_artist:${acct}`, owner), redis.hDel(`brand_owner_genres:${acct}`, owner), redis.hDel(`brand_owner_links:${acct}`, owner),
    redis.hGetAll(`brand_artist_label:${acct}`).then(m => { const gone = Object.keys(m || {}).filter(a => m[a] === owner); return gone.length ? redis.hDel(`brand_artist_label:${acct}`, gone) : null; }),
    redis.sAdd(`brand_hidden_owners:${acct}`, owner),
  ]);
  await redis.incr('la_venues_ver').catch(() => {});   // gone from the account menus of every running copy (markVenuesChanged in api/_venues.js)
}

export async function forgetAccountLinks(redis, slug) {
  const handle = await redis.hGet('la_username_of', slug);
  if (handle && (await redis.hGet('la_usernames', handle)) === slug) await redis.hDel('la_usernames', handle);
  await redis.hDel('la_username_of', slug);
  // The person who signed it up had the account's @username as theirs: they pick their own next time they sign in
  if (handle) {
    const byEmail = await redis.hGetAll('la_username_of_email') || {};
    const gone = Object.keys(byEmail).filter(e => byEmail[e] === handle);
    if (gone.length) await redis.hDel('la_username_of_email', gone);
  }
  const parse = v => { try { return JSON.parse(v); } catch { return null; } };
  for (const [id, v] of Object.entries(await redis.hGetAll(`la_link_requests:${slug}`) || {})) {
    const q = parse(v); if (q?.from) await redis.hDel(`la_link_sent:${q.from}`, id);
  }
  for (const [id, v] of Object.entries(await redis.hGetAll(`la_link_sent:${slug}`) || {})) {
    const q = parse(v); if (q?.to) await redis.hDel(`la_link_requests:${q.to}`, id);
  }
  await redis.del([`la_link_requests:${slug}`, `la_link_sent:${slug}`, `la_notes:${slug}`]);
  const linked = await redis.hGetAll('la_linked') || {};
  // A record label or venue folder another account had for this one goes too (its name, picture, links): the
  // name of a deleted account isn't offered anywhere again (Brand Kit, the dropdowns on Upload and Edit session)
  for (const k of Object.keys(linked)) {
    if (linked[k] !== slug) continue;
    const [acct, owner] = [k.slice(0, k.indexOf('|')), k.slice(k.indexOf('|') + 1)];
    if (acct && /^(label|venue)-/.test(owner)) await forgetFolder(redis, acct, owner).catch(() => {});
  }
  const ends = Object.keys(linked).filter(k => k.startsWith(slug + '|') || linked[k] === slug);
  if (ends.length) await redis.hDel('la_linked', ends);
}

// Notifications (the bell in the top bar, nav-component.js): what happened between accounts and people — asked to
// add you, accepted or declined, signed up, removed. One list per account (slug) and per person ("person:<email>"),
// newest first, kept for good (the bell shows the newest and pages back with See more). Whether they're read: the
// time each person last pressed Mark all as read.
export const notesKey = target => `la_notes:${target}`;
export const notesReadKey = email => `la_notes_read:${String(email || '').toLowerCase()}`;
export async function notify(redis, target, note) {
  if (!target) return;
  const k = notesKey(target), id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  try {
    await redis.lPush(k, JSON.stringify({ id, at: Date.now(), ...note }));
    await redis.lTrim(k, 0, 9999);   // never expire; only past 10,000 does the oldest one go
    console.log('[notes] added', target.startsWith('person:') ? 'person' : target, '·', note.who, note.what);
  } catch (e) { console.error('[notify]', target, e.message); }   // a note that can't be kept never stops the action
}

const folderOf = name => 'artist-' + (String(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x');
const nameOfAccount = async (redis, slug, cfg) => (await redis.get(`brand_org_name:${slug}`)) || cfg?.name || slug;
const typeOfAccount = async (redis, slug) => (await redis.get(`brand_org_type:${slug}`)) || (await redis.get(`account_type:${slug}`)) || 'venue';

// New vertical clips uploaded to a set (api/mux-webhook.js, when one is ready): the artist (and their record
// label) with access to the account hear of it, and so does every venue or label the account is linked into.
// One note per set an hour, however many clips came.
export async function notifyClips(redis, slug, cfg, artist, date) {
  if (!slug || !artist) return;
  if (!(await redis.set(`la_note_once:clips:${slug}:${artist}|${date || ''}`, '1', { NX: true, EX: 3600 }))) return;
  const who = await nameOfAccount(redis, slug, cfg), kind = await typeOfAccount(redis, slug), pic = [slug, 'venue'];
  const emailsOf = async o => { try { return JSON.parse(await redis.hGet(`artist_access:${slug}`, o) || '[]'); } catch { return []; } };
  const name = String(artist).toUpperCase();
  // A B2B set ("A B2B B"): each of its artists (and their labels) hears of it, once per person
  const parts = String(artist).split(/\s+b2b\s+/i).map(x => x.trim()).filter(Boolean);
  const told = new Set();
  for (const n of parts.length > 1 ? [artist, ...parts] : [artist]) {
    const owner = folderOf(n), label = await redis.hGet(`brand_artist_label:${slug}`, owner);
    for (const e of await emailsOf(owner)) if (!told.has(e)) { told.add(e); await notify(redis, 'person:' + e, { who, kind, pic, what: 'uploaded new vertical clips of your set' + (parts.length > 1 ? ' (' + name + ')' : ''), href: '/' }); }
    if (label) for (const e of await emailsOf(label)) if (!told.has(e)) { told.add(e); await notify(redis, 'person:' + e, { who, kind, pic, what: 'uploaded new vertical clips of ' + name, href: '/' }); }
  }
  const linked = await redis.hGetAll('la_linked') || {};
  const into = [...new Set(Object.keys(linked).filter(k => linked[k] === slug).map(k => k.split('|')[0]))];
  for (const s of into) await notify(redis, s, { who, kind, pic, what: 'uploaded new vertical clips', href: '/' });
}

// The auto edit of a set is ready (api/mux-webhook.js, when the EDIT asset is ready): the account hears of it, to
// watch it and confirm it in Distribution History. Once per edit.
export async function notifyEdit(redis, slug, cfg, artist, date, assetId) {
  if (!slug || !artist) return;
  if (!(await redis.set(`la_note_once:edit:${assetId}`, '1', { NX: true, EX: 7 * 86400 }))) return;
  const kind = await typeOfAccount(redis, slug), d = Date.parse(String(date || '') + 'T12:00:00Z');
  const when = d ? ' (' + new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) + ')' : '';
  await notify(redis, slug, { who: String(artist).toUpperCase(), kind, pic: [slug, 'venue'], what: 'auto edit' + when + ' is ready: watch it, then confirm it in Distribution History', href: '/' });
}
