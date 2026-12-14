// The links between accounts: "<account>|<folder>" → the account (or "person:<email>") linked into that folder of
// its Brand Kit. All of them are in one list (la_linked) that grows with every client; reading it whole to find one
// account's links got slower with each one. Each account now also has its own two short lists, kept with it:
//   la_linked_of:<account>  folder → who is linked into it      (an account's own links)
//   la_linked_to:<who>      "<account>|<folder>" of each place it's linked into
// Built once from the whole list (the first time it's needed), then kept up to date by linkSet and linkDel, the only
// way links are written. la_linked itself stays the record (and the single-link reads, hGet, still use it): every
// answer is checked against it (only the few links found), and the lists are built again once a day, so a link
// written by an older copy of the site while a new one went live is never missed for long.
export const LINKED = 'la_linked';
const READY = 'la_linked_idx';
const ofKey = acct => 'la_linked_of:' + acct;
const toKey = who => 'la_linked_to:' + who;
const split = k => { const i = k.indexOf('|'); return [k.slice(0, i), k.slice(i + 1)]; };

let built = 0;
export function _resetLinkIndex() { built = 0; }   // tests

async function ensure(r) {
  if (Date.now() - built < 60e3) return;
  if (await r.get(READY)) { built = Date.now(); return; }
  const all = await r.hGetAll(LINKED) || {};
  const writes = [];
  for (const [k, to] of Object.entries(all)) {
    const [acct, owner] = split(k);
    if (!acct || !to) continue;
    writes.push(r.hSet(ofKey(acct), owner, to), r.sAdd(toKey(to), k));
  }
  await Promise.all(writes);
  await r.set(READY, '1', { EX: 86400 });
  built = Date.now();
  console.log('[linked] lists built for', Object.keys(all).length, 'links');
}

// Link a folder of an account to another account (or person)
export async function linkSet(r, acct, owner, to) {
  const k = acct + '|' + owner, was = await r.hGet(LINKED, k);
  await Promise.all([r.hSet(LINKED, k, to), r.hSet(ofKey(acct), owner, to), r.sAdd(toKey(to), k), was && was !== to ? r.sRem(toKey(was), k) : null]);
}

// End links, by "<account>|<folder>" (one or several)
export async function linkDel(r, keys) {
  keys = [].concat(keys).filter(Boolean);
  if (!keys.length) return;
  const was = await r.hmGet(LINKED, keys);
  await Promise.all([r.hDel(LINKED, keys), ...keys.flatMap((k, i) => {
    const [acct, owner] = split(k);
    return [r.hDel(ofKey(acct), owner), was[i] ? r.sRem(toKey(was[i]), k) : null];
  })]);
}

// An account's own links: { folder: who }
export async function linksOf(r, acct) {
  await ensure(r);
  const m = await r.hGetAll(ofKey(acct)) || {}, owners = Object.keys(m);
  if (!owners.length) return {};
  const now = await r.hmGet(LINKED, owners.map(o => acct + '|' + o)), out = {};
  owners.forEach((o, i) => { if (now[i]) out[o] = now[i]; });
  return out;
}

// Every place these accounts (or people) are linked into: [["<account>|<folder>", who], …]
export async function linksTo(r, whos) {
  await ensure(r);
  whos = [...new Set([].concat(whos).filter(Boolean))];
  const sets = await Promise.all(whos.map(w => r.sMembers(toKey(w))));
  const pairs = whos.flatMap((w, i) => (sets[i] || []).map(k => [k, w]));
  if (!pairs.length) return [];
  const now = await r.hmGet(LINKED, pairs.map(p => p[0]));
  return pairs.filter((p, i) => now[i] === p[1]);
}
