import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { Resend } from 'resend';
import { getWebSessionAuth, getVenuesConfig, refreshRegistry, accountLogins, LOGINS_KEY, ROLES_KEY, EDITS_KEY } from './_venues.js';
import { readAssignments, stripeClient, SEAT_PRICE, SEATS_KEY, seatsIncluded, isSeatItem, planItemOf } from './_billing.js';
import { accessInviteEmail, mailError, sendFromInbox } from './_emails.js';
import { personSlug } from './_kits.js';
import { avatarOf } from './brand.js';

// Team members (Team page): the people who sign in to the whole account besides the emails it was set up with,
// each an Admin (manages the account, as before) or a Viewer (opens and downloads; see viewerAllowed in _venues.js).
// They get an email to sign in with Google and pick their own @username. Seats: seatsIncluded by the plan, and more
// at £5 a month each on the plan's subscription.
//   GET                                       the members, their seats and what more cost
//   POST { action: 'add', email, role }       role: 'owner' | 'admin' | 'viewer'; refused when every seat is taken.
//                                             Only an owner adds, changes or removes an owner; seats are bought by owners
//   POST { action: 'role', email, role }      change what they can do
//   POST { action: 'remove', email }          their sign-in stops working; the seat is free again
//   POST { action: 'resend', email }          the email again
//   POST { action: 'seats', extra }           how many seats beyond the plan's, charged now for the rest of the month
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEAT_LOOKUP = 'la_team_seat_gbp_' + SEAT_PRICE * 100;

async function withRedis(fn) {
  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  await redis.connect();
  try { return await fn(redis); } finally { await redis.quit().catch(() => {}); }
}
// The same rule as loginRole (_venues.js), read from the roles just saved (the registry may be a moment behind)
const loginRoleFrom = (roles, email) => roles[email] === 'viewer' || roles[email] === 'owner' ? roles[email] : 'admin';
const parse = (v, d) => { try { return JSON.parse(v) ?? d; } catch { return d; } };

async function stateOf(r, slug) {
  const cfg = { slug, ...getVenuesConfig()[slug] };
  const [assign, extraRaw, rolesRaw, name] = await Promise.all([readAssignments(r, slug), r.hGet(SEATS_KEY, slug), r.hGet(ROLES_KEY, slug), r.get(`brand_org_name:${slug}`)]);
  const a = assign.venue || {}, roles = parse(rolesRaw, {}) || {};
  const logins = accountLogins(slug, cfg);
  const [handles, names] = logins.length ? await Promise.all([r.hmGet('la_username_of_email', logins.map(l => l.email)), r.hmGet('la_person_name', logins.map(l => l.email))]) : [[], []];
  const members = logins.map((l, i) => ({ email: l.email, owner: !l.added, role: !l.added ? 'owner' : loginRoleFrom(roles, l.email), username: handles[i] || '', name: names[i] || '' }));
  // Each one's picture, as everywhere else: the account their @username is (its profile picture or logo), else
  // their own Brand Kit; the account's own login without one has the account's
  const targets = members.some(m => m.username) ? await r.hmGet('la_usernames', members.map(m => m.username || '-')) : [];
  for (const [i, m] of members.entries()) {
    const t = m.username ? targets[i] : null;
    let pic = { src: '' };
    if (t && !t.startsWith('person:')) pic = await avatarOf(r, t, 'venue', true).catch(() => pic);
    else if (t) for (const o of ['artist-self', 'label-self']) { if (!pic.src) pic = await avatarOf(r, personSlug(m.email), o, true).catch(() => pic); }
    // …else the picture they set on their own Profile page (a Viewer or Admin without an account of their own)
    if (!pic.src && !m.owner) pic = await avatarOf(r, personSlug(m.email), 'artist-self', true).catch(() => pic);
    if (!pic.src && m.owner) pic = await avatarOf(r, slug, 'venue', true).catch(() => pic);
    m.avatar = pic.src || ''; m.avatarLogo = !!pic.src && !pic.photo;
  }
  const included = seatsIncluded(a.plan || ''), extra = Math.max(0, Number(extraRaw) || 0);
  const used = members.filter(m => !m.owner).length;
  const subId = a.subscriptionId || getVenuesConfig()[slug]?.subscription || '';
  return { name: name || cfg.name || slug, members, seats: { included, extra, used, total: included + extra }, trial: included === 2, canBuy: !!subId && included !== 2, subId, seatPrice: SEAT_PRICE };
}

async function sendInvite(slug, account, email, role) {
  const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
  if (!key) return { emailed: false };
  try {
    const m = accessInviteEmail({ kind: role === 'viewer' ? 'viewer' : 'team', account, email });
    const r = await sendFromInbox(new Resend(key), { to: email, subject: m.subject, html: m.html, text: m.text });
    if (r?.error) { console.error('[team] invite email', slug, mailError(r.error)); return { emailed: false }; }
    return { emailed: true };
  } catch (e) { console.error('[team] invite email', slug, mailError(e)); return { emailed: false }; }
}

// The seat price in Stripe's catalog, made the first time it's needed
async function seatPrice(stripe) {
  const found = await stripe.prices.list({ lookup_keys: [SEAT_LOOKUP], active: true, limit: 1 });
  if (found.data[0]) return found.data[0];
  return stripe.prices.create({ currency: 'gbp', unit_amount: SEAT_PRICE * 100, recurring: { interval: 'month' }, tax_behavior: 'exclusive', lookup_key: SEAT_LOOKUP, metadata: { la: 'team-seat' }, product_data: { name: 'local / assets™ · Team seat', metadata: { la: 'team-seat' } } });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  const slug = session.venueSlug;
  if (!slug) return res.status(403).json({ error: 'No account' });
  // Artists with access don't see the account's team
  if (session.member) return res.status(403).json({ error: 'Only the account\'s team can do this' });

  try {
    if (req.method === 'GET') {
      const st = await withRedis(r => stateOf(r, slug));
      delete st.subId;
      const me = st.members.find(m => m.email === session.email);
      return res.status(200).json({ ...st, me: { email: session.email, role: session.viewer ? 'viewer' : session.role || me?.role || 'admin' } });
    }
    if (req.method !== 'POST') return res.status(405).end();
    if (session.viewer) return res.status(403).json({ error: 'You\'re a Viewer on this account. Ask an admin to change the team.' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const email = String(body.email || '').toLowerCase().trim();
    const role = ['viewer', 'owner'].includes(body.role) ? body.role : 'admin';
    const ownerOnly = 'Only an owner of the account can do this';

    if (['add', 'role', 'remove', 'resend'].includes(body.action)) {
      if (!EMAIL.test(email) || email.length > 120) return res.status(400).json({ error: 'Enter a full email' });
      const out = await withRedis(async r => {
        const st = await stateOf(r, slug), m = st.members.find(x => x.email === email);
        // Owners are made, changed and removed by owners
        if (session.role !== 'owner' && ((['add', 'role'].includes(body.action) && role === 'owner') || (m && m.role === 'owner'))) return { status: 403, error: ownerOnly };
        if (body.action === 'add') {
          if (m) return { status: 409, error: email + ' is already on the team' };
          if (st.seats.used >= st.seats.total) return { status: 402, error: st.trial ? 'The Trial Month has 2 team seats. Move to a paid plan in Billing for more.' : 'Every seat is taken. Add seats to invite more people.' };
          const n = await r.incr(`la_rate:mail:${slug}`); if (n === 1) await r.expire(`la_rate:mail:${slug}`, 86400);
          if (n > 50) return { status: 429, error: 'Too many invites today: try again tomorrow' };
          const cur = parse(await r.hGet(LOGINS_KEY, slug), []); if (!cur.includes(email)) cur.push(email);
          await r.hSet(LOGINS_KEY, slug, JSON.stringify(cur));
          // Taken off in Accounts → Logins before: back on
          const ed = parse(await r.hGet(EDITS_KEY, slug), {});
          if ((ed.removed || []).includes(email)) await r.hSet(EDITS_KEY, slug, JSON.stringify({ ...ed, removed: ed.removed.filter(e => e !== email) }));
        } else {
          if (!m) return { status: 404, error: email + ' isn\'t on the team' };
          if (m.owner) return { status: 400, error: 'The account\'s own login can\'t be changed here' };
          if (body.action === 'remove' && email === session.email) return { status: 400, error: 'You can\'t remove yourself. Ask another admin.' };
        }
        if (body.action === 'add' || body.action === 'role') {
          const roles = parse(await r.hGet(ROLES_KEY, slug), {}) || {};
          if (role === 'viewer' || role === 'owner') roles[email] = role; else delete roles[email];
          Object.keys(roles).length ? await r.hSet(ROLES_KEY, slug, JSON.stringify(roles)) : await r.hDel(ROLES_KEY, slug);
        }
        if (body.action === 'remove') {
          const cur = parse(await r.hGet(LOGINS_KEY, slug), []).filter(e => e !== email);
          cur.length ? await r.hSet(LOGINS_KEY, slug, JSON.stringify(cur)) : await r.hDel(LOGINS_KEY, slug);
          const roles = parse(await r.hGet(ROLES_KEY, slug), {}) || {}; delete roles[email];
          Object.keys(roles).length ? await r.hSet(ROLES_KEY, slug, JSON.stringify(roles)) : await r.hDel(ROLES_KEY, slug);
        }
        if (body.action === 'resend') {
          const n = await r.incr(`la_rate:mailto:${email}`); if (n === 1) await r.expire(`la_rate:mailto:${email}`, 86400);
          if (n > 3) return { status: 429, error: 'Sent too many times today: try again tomorrow' };
        }
        await refreshRegistry(r);
        return { status: 200, name: st.name, role: body.action === 'resend' ? m.role : role };
      });
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      const sent = body.action === 'add' || body.action === 'resend' ? await sendInvite(slug, out.name, email, out.role) : {};
      console.log('[team]', body.action, slug, body.action === 'add' || body.action === 'role' ? role : '', 'by', session.email);
      const st = await withRedis(r => stateOf(r, slug)); delete st.subId;
      return res.status(200).json({ ok: true, ...sent, ...st });
    }

    if (body.action === 'seats') {
      if (session.role !== 'owner') return res.status(403).json({ error: 'Seats are bought by an owner of the account' });
      const extra = Math.max(0, Math.min(100, Math.round(Number(body.extra) || 0)));
      const stripe = stripeClient();
      if (!stripe) return res.status(503).json({ error: 'Payments aren\'t set up' });
      const out = await withRedis(async r => {
        const st = await stateOf(r, slug);
        if (st.trial) return { status: 402, error: 'The Trial Month has 2 team seats. Move to a paid plan in Billing for more.' };
        if (!st.subId) return { status: 400, error: 'Seats are added to a monthly plan. Choose one in Billing first.' };
        if (st.seats.included + extra < st.seats.used) return { status: 400, error: `${st.seats.used} people are on the team: remove someone first` };
        const sub = await stripe.subscriptions.retrieve(st.subId).catch(() => null);
        if (!sub || ['canceled', 'incomplete_expired'].includes(sub.status) || !planItemOf(sub)) return { status: 400, error: 'Your plan isn\'t active. Check Billing.' };
        const item = sub.items.data.find(isSeatItem);
        const items = item ? [extra ? { id: item.id, quantity: extra } : { id: item.id, deleted: true }]
          : extra ? [{ price: (await seatPrice(stripe)).id, quantity: extra }] : [];
        // Charged now for the rest of this month; a declined card changes nothing
        if (items.length) await stripe.subscriptions.update(st.subId, { items, proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete' });
        extra ? await r.hSet(SEATS_KEY, slug, String(extra)) : await r.hDel(SEATS_KEY, slug);
        const now = await stateOf(r, slug); delete now.subId;
        return { status: 200, ...now };
      }).catch(e => ({ status: 402, error: e?.type === 'StripeCardError' ? 'The card was declined, so nothing changed. Update it in Billing.' : 'Could not change the seats: ' + e.message }));
      console.log('[team] seats', slug, extra, out.status, 'by', session.email);
      const { status, ...rest } = out;
      return res.status(status).json(rest);
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('[team]', e.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
