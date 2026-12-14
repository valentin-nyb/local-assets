// An invited artist (or record label) without an account of their own, whom no venue or label works with any
// more: their Brand Kit (api/_kits.js) and @username are kept 10 days. Signing up for a plan of their own with the
// same email moves both into the new account (adoptKit); a venue or label adding them again keeps them
// (clearOrphan); otherwise the daily sweep deletes them everywhere (sweepOrphans, api/orphans.js).
import { Resend } from 'resend';
import { blist as list, bdel as del, bcopy as copy } from './_brandstore.js';
import { personSlug } from './_kits.js';
import { linksTo, linkSet } from './_linked.js';
import { notify, notesKey, notesReadKey } from './_links.js';
import { MEMBERS_KEY, findVenuesByEmail, refreshRegistry } from './_venues.js';
import { kitEndingEmail, mailFrom } from './_emails.js';

export const ORPHANS = 'la_orphans';   // email → { at, until, from, name, kind }
const GRACE = 10 * 86400e3;
const kitPrefixes = email => ['artist', 'label'].map(k => `brand/${personSlug(email)}/${k}-self/`);
const blobsIn = async prefix => { const out = []; let cursor; do { const page = await list({ prefix, cursor, limit: 1000 }); out.push(...page.blobs); cursor = page.hasMore ? page.cursor : undefined; } while (cursor); return out; };

// After their access ended somewhere: if nowhere else has them and they have no account, the 10 days start
export async function checkOrphan(redis, email, { from, name, kind } = {}) {
  email = String(email || '').toLowerCase().trim();
  if (!email || await redis.hExists(ORPHANS, email)) return false;
  let left = []; try { left = JSON.parse(await redis.hGet(MEMBERS_KEY, email) || '[]'); } catch {}
  if (left.length) return false;
  await refreshRegistry(redis).catch(() => {});
  if (findVenuesByEmail(email).some(v => !v.member)) return false;   // an account of their own (or a team login)
  // Nothing to keep or lose: no kit and no @username
  const handle = await redis.hGet('la_username_of_email', email);
  let files = 0; for (const p of kitPrefixes(email)) files += (await list({ prefix: p, limit: 1 })).blobs.length;
  if (!handle && !files) return false;
  const until = Date.now() + GRACE;
  await redis.hSet(ORPHANS, email, JSON.stringify({ at: Date.now(), until, from: from || '', name: name || '', kind: kind || 'artist' }));
  await notify(redis, 'person:' + email, { who: from || 'local / assets™', kind: 'venue', what: 'ended your access. Your Brand Kit and @username are kept 10 days: move to a plan of your own to keep them', href: '/#pricing' });
  const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
  if (key) {
    const m = kitEndingEmail({ name: name || (handle ? '@' + handle : 'Your Brand Kit'), from: from || 'A venue', until, kind });
    await new Resend(key).emails.send({ from: mailFrom(), to: email, subject: m.subject, html: m.html, text: m.text }).catch(e => console.error('[orphans] email', e.message));
  }
  console.log('[orphans] kept 10 days', email.replace(/(^.).*(@.*$)/, '$1…$2'));
  return true;
}

// Added again by a venue or label: nothing to delete
export async function clearOrphan(redis, email) {
  await redis.hDel(ORPHANS, String(email || '').toLowerCase().trim());
}

// Their kit's files into the account's own Brand Kit: each copied, then taken off the old place (a copy that
// fails leaves the file where it was, to try again)
export async function moveKitFiles(email, slug) {
  let n = 0;
  for (const from of kitPrefixes(String(email || '').toLowerCase().trim())) {
    for (const b of await blobsIn(from)) {
      try { await copy(b.url, `brand/${slug}/venue/` + b.pathname.slice(from.length), { access: 'public', addRandomSuffix: false, allowOverwrite: true }); await del(b.url); n++; }
      catch (e) { console.error('[orphans] adopt', b.pathname, e.message); }
    }
  }
  return n;
}

// After their files moved: everything that named them by address (a watermark's logo, a profile picture, a file's
// label, in any account) names the new place. Run once per move (la_adopted_refs).
export async function rewriteKitRefs(redis, email, slug) {
  email = String(email || '').toLowerCase().trim();
  const to = `brand/${slug}/venue/`, froms = kitPrefixes(email);
  const swap = v => froms.reduce((x, f) => x.split(f).join(to), String(v));
  let n = 0;
  for (const match of ['brand_*', 'watermark_*']) {
    let cursor = '0';
    do {
      const page = await redis.scan(cursor, { MATCH: match, COUNT: 500 });
      cursor = String(page.cursor);
      for (const key of page.keys) {
        const type = await redis.type(key);
        if (type === 'string') {
          const v = await redis.get(key);
          if (v && froms.some(f => v.includes(f))) { await redis.set(key, swap(v), { KEEPTTL: true }); n++; }
        } else if (type === 'hash') {
          const h = await redis.hGetAll(key) || {};
          for (const [f, v] of Object.entries(h)) {
            const nf = swap(f), nv = swap(v);
            if (nf === f && nv === v) continue;
            if (nf !== f) await redis.hDel(key, f);
            await redis.hSet(key, nf, nv); n++;
          }
        }
      }
    } while (cursor !== '0');
  }
  // Their own kit's labels and profile picture: the account's now
  const ps = personSlug(email);
  for (const k of ['artist-self', 'label-self']) {
    const pic = await redis.hGet(`brand_owner_photo:${ps}`, k);
    if (pic && !(await redis.hGet(`brand_owner_photo:${slug}`, 'venue'))) { await redis.hSet(`brand_owner_photo:${slug}`, 'venue', swap(pic)); n++; }
  }
  const labels = await redis.hGetAll(`brand_file_label:${ps}`) || {};
  for (const [f, v] of Object.entries(labels)) { await redis.hSet(`brand_file_label:${slug}`, swap(f), v); n++; }
  if (Object.keys(labels).length) await redis.del(`brand_file_label:${ps}`);
  await redis.hSet('la_adopted_refs', email, String(Date.now()));
  if (n) console.log('[orphans] adopt: renamed', n, 'references into', slug);
  return n;
}

// Signed up for a plan of their own: their kit becomes the new account's own Brand Kit, their @username its
export async function adoptKit(redis, email, slug) {
  email = String(email || '').toLowerCase().trim();
  if (!email || !slug) return 0;
  const n = await moveKitFiles(email, slug);
  if (n) await rewriteKitRefs(redis, email, slug).catch(e => console.error('[orphans] adopt refs', e.message));
  // The venues and labels that linked them (or gave their login access) show the account's kit from now on
  await redis.hSet('la_adopted', email, slug);
  for (const [k] of await linksTo(redis, ['person:' + email])) await linkSet(redis, k.slice(0, k.indexOf('|')), k.slice(k.indexOf('|') + 1), slug);
  const handle = await redis.hGet('la_username_of_email', email);
  if (handle && (await redis.hGet('la_usernames', handle)) === 'person:' + email && !(await redis.hGet('la_username_of', slug))) {
    await redis.hSet('la_usernames', handle, slug);
    await redis.hSet('la_username_of', slug, handle);
  }
  await clearOrphan(redis, email);
  if (n || handle) console.log('[orphans] adopted into', slug, n, 'files', handle ? '@' + handle : '');
  return n;
}

// Every day: those whose 10 days are over lose their kit, @username, notifications and waiting requests
export async function sweepOrphans(redis) {
  const all = await redis.hGetAll(ORPHANS) || {};
  let done = 0;
  for (const [email, raw] of Object.entries(all)) {
    let o = null; try { o = JSON.parse(raw); } catch {}
    if (!o || o.until > Date.now()) continue;
    // Added again, or an account of their own since: kept
    let left = []; try { left = JSON.parse(await redis.hGet(MEMBERS_KEY, email) || '[]'); } catch {}
    if (left.length || findVenuesByEmail(email).some(v => !v.member)) { await clearOrphan(redis, email); continue; }
    for (const p of kitPrefixes(email)) { const b = await blobsIn(p); for (let i = 0; i < b.length; i += 500) await del(b.slice(i, i + 500).map(x => x.url)); }
    const handle = await redis.hGet('la_username_of_email', email);
    if (handle && (await redis.hGet('la_usernames', handle)) === 'person:' + email) await redis.hDel('la_usernames', handle);
    await redis.hDel('la_username_of_email', email);
    const target = 'person:' + email;
    for (const [id, v] of Object.entries(await redis.hGetAll(`la_link_requests:${target}`) || {})) { try { const q = JSON.parse(v); if (q.from) await redis.hDel(`la_link_sent:${q.from}`, id); } catch {} }
    await redis.del([`la_link_requests:${target}`, notesKey(target), notesReadKey(email)]);
    await redis.hDel(`brand_owner_photo:${personSlug(email)}`, ['artist-self', 'label-self']);
    await clearOrphan(redis, email);
    done++;
    console.log('[orphans] deleted', email.replace(/(^.).*(@.*$)/, '$1…$2'));
  }
  return done;
}
