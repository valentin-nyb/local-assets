import './_report.js';   // errors go to Rollbar
import Stripe from 'stripe';
import { createClient } from 'redis';
import { readPlans, planForType, commitEndFor, TRIAL_FEES, TRIAL_REQUESTS_KEY, TRIAL_INVITES_KEY } from './_billing.js';
import { randomBytes } from 'node:crypto';
import { Resend } from 'resend';
import { inviteRequestEmail, inviteReceivedEmail, sendFromInbox, mailError } from './_emails.js';
import { notify } from './_links.js';
import { createCheckout } from './_checkout.js';
import { getWebSessionAuth } from './_venues.js';

// Sign-up from the home page: a tier, the account type (venue, record label or artist) and its name.
// Monthly plans are a Stripe subscription; pay as you go saves the card (and takes any sign-up fee,
// e.g. the DJ Trial Month). The account is created when Stripe confirms (api/stripe-webhook.js),
// with ready video storage when there is some (api/_mux-pool.js).
const TYPES = ['venue', 'label', 'artist'];

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://local-assets.com');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const sk = process.env.LA_STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY;
  if (!sk) return res.status(503).json({ error: 'payments_not_configured' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch {} }
  // An invited artist (or record label) upgrading from their Billing page: an account of their own, with the email
  // they sign in with (so their Brand Kit and @username come with them, adoptKit), back to Billing afterwards
  const signedIn = req.headers.authorization ? getWebSessionAuth(req) : null, member = signedIn?.member ? signedIn : null;
  const trialCode = String(body?.trialCode || '').slice(0, 64);
  // The home page asks whether the trial link it was opened with still works: a person's own, from an accepted
  // "Get invited" request (with the type they asked as)
  if (body?.action === 'checkTrial') {
    const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
    try {
      await redis.connect();
      let inv = null; try { inv = trialCode ? JSON.parse(await redis.hGet(TRIAL_INVITES_KEY, trialCode) || 'null') : null; } catch {}
      return res.status(200).json(inv ? { ok: true, type: inv.type, name: inv.name } : { ok: false });
    } finally { await redis.quit().catch(() => {}); }
  }
  // "Get invited": a name, surname and email, for local / assets to accept or decline in Accounts
  if (body?.action === 'requestInvite') {
    const clean = v => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
    const first = clean(body.first), last = clean(body.last), email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const type = TYPES.includes(body.type) ? body.type : 'artist';
    if (!first || !last) return res.status(400).json({ error: 'Enter your name and surname' });
    if (!/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
    const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
    try {
      await redis.connect();
      const all = Object.values(await redis.hGetAll(TRIAL_REQUESTS_KEY) || {}).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
      // One request, once: no new request with an email, name or surname already asked with (whatever the answer)
      const nameKey = v => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      const f = nameKey(first), l = nameKey(last);
      if (all.some(x => x.email === email || nameKey(x.first) === f || nameKey(x.last) === l)) return res.status(409).json({ error: 'You\'ve already asked for an invite. We\'ll email you once we\'ve looked at it.' });
      if (all.filter(x => x.status === 'pending').length >= 500) return res.status(429).json({ error: 'Too many requests right now. Try again later.' });
      const id = randomBytes(6).toString('hex');
      await redis.hSet(TRIAL_REQUESTS_KEY, id, JSON.stringify({ id, first, last, email, type, at: Date.now(), status: 'pending' }));
      console.log('[signup] invite requested', type);
      // A note in the bell and an email to local / assets for each new request
      const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
      const admins = (process.env.BILLING_ADMINS || 'info@local-assets.com').split(/[\s,]+/).map(s => s.toLowerCase()).filter(Boolean);
      for (const a of admins) await notify(redis, 'person:' + a, { who: `${first} ${last}`, kind: type, what: `asked for an invite as ${{ artist: 'an artist', label: 'a record label', venue: 'a venue' }[type]}`, href: '/accounts#ac-req' });
      if (key) try {
        const m = inviteRequestEmail({ first, last, email, type });
        const r = await sendFromInbox(new Resend(key), { to: admins, subject: m.subject, html: m.html, text: m.text });
        if (r?.error) console.error('[signup] invite request email', mailError(r.error));
        // ...and to the person: we have their request
        const t = inviteReceivedEmail({ first, type });
        const r2 = await sendFromInbox(new Resend(key), { to: email, subject: t.subject, html: t.html, text: t.text });
        if (r2?.error) console.error('[signup] invite received email', mailError(r2.error));
      } catch (e) { console.error('[signup] invite request email', e.message); }
      return res.status(200).json({ ok: true });
    } finally { await redis.quit().catch(() => {}); }
  }
  // "Get invited" as a record label or a venue: their details, then straight to Stripe for the Trial Month's
  // joining fee (TRIAL_FEES). Once it's paid the account is made and its invite (the welcome email) goes out
  // (api/stripe-webhook.js); the request shows in Accounts as paid
  if (body?.action === 'payInvite') {
    const clean = v => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
    const first = clean(body.first), last = clean(body.last), org = clean(body.accountName), email = String(body.email || '').trim().toLowerCase().slice(0, 120);
    const type = body.type === 'venue' || body.type === 'label' ? body.type : '';
    if (!type) return res.status(400).json({ error: 'Choose a record label or a venue' });
    if (!org) return res.status(400).json({ error: `Enter your ${type === 'venue' ? 'venue' : 'label'}’s name` });
    if (!first || !last) return res.status(400).json({ error: 'Enter your name and surname' });
    if (!/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
    const fee = Number(TRIAL_FEES[type]) || 0;
    if (!(fee > 0)) return res.status(400).json({ error: 'Unknown plan' });
    const tierName = (type === 'venue' ? 'Venue' : 'Label') + ' Trial Month';
    const metadata = { kind: 'signup', tier: 'dj-trial', tierName, accountType: type, accountName: org, payg: '1', first, last, viaInvite: '1' };
    try {
      const session = await createCheckout(new Stripe(sk), {
        mode: 'payment', customer_email: email, customer_creation: 'always', billing_address_collection: 'required', allow_promotion_codes: true,
        success_url: 'https://local-assets.com/?signup=success', cancel_url: 'https://local-assets.com/?signup=cancelled', metadata,
        line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: Math.round(fee * 100), tax_behavior: 'exclusive', product_data: { name: `local / assets™ · ${tierName} · sign-up` } } }],
        payment_intent_data: { setup_future_usage: 'off_session', metadata },
        invoice_creation: { enabled: true, invoice_data: { description: `local / assets™ · ${tierName}`, metadata } },
      });
      console.log('[signup] invite checkout', type);
      return res.status(200).json({ url: session.url });
    } catch (e) {
      console.error('[create-checkout] invite', e.message);
      return res.status(502).json({ error: 'Payment could not start. Try again in a moment.' });
    }
  }
  if (member) body = { ...body, accountType: String(member.member.owner || '').startsWith('label-') ? 'label' : 'artist', accountName: body?.accountName || member.member.name };
  const accountType = TYPES.includes(body?.accountType) ? body.accountType : null;
  const accountName = String(body?.accountName || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
  if (!accountType || !accountName) return res.status(400).json({ error: 'Choose the account type and enter its name' });

  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  let plan, invited = false;
  try {
    await redis.connect(); plan = (await readPlans(redis)).find(p => p.id === body?.tier);
    invited = !!trialCode && !!(await redis.hExists(TRIAL_INVITES_KEY, trialCode));
  }
  finally { await redis.quit().catch(() => {}); }
  // The old stand-alone pay-as-you-go plan (now a toggle on every plan) can't be signed up for
  if (!plan || plan.id === 'payg') return res.status(400).json({ error: 'Unknown plan' });
  // The Trial Month is for a venue, an artist or a label, and is named for the one signing up
  // ...and its join price is the one for that type: free for an artist (the Free plan), £149 record label, £349 venue (TRIAL_FEES)
  // ...and only by invite: from the link in an accepted request's email (an artist already on the platform upgrading from Billing needs none)
  if (plan.id === 'dj-trial' && !member && !invited) return res.status(403).json({ error: 'The trial is by invite only. Use Get invited to ask for one.' });
  if (plan.id === 'dj-trial') plan = { ...plan, name: accountType === 'artist' ? 'Free' : ({ venue: 'Venue', label: 'Label' }[accountType]) + ' Trial Month', signupFee: TRIAL_FEES[accountType] ?? TRIAL_FEES.label };
  // A monthly plan at the price and name for this account type (Artist £29, Label £499, Venue £995)
  plan = planForType(plan, accountType);
  const fee = Number(plan.signupFee) > 0 ? Number(plan.signupFee) : 0;

  try {
    const stripe = new Stripe(sk);
    // Pay as you go (usage above the plan charged to the card on the 1st): chosen at sign-up, always on without a monthly price
    const payg = !(plan.price > 0) || body?.payg === true;
    const commitEnd = commitEndFor(plan.id, accountType);   // Live-Set, and Pro with its camera: 12-month minimum
    const metadata = { kind: 'signup', tier: plan.id, tierName: plan.name, accountType, accountName, payg: payg ? '1' : '0', ...(commitEnd ? { commitEnd, minimumMonths: '12' } : {}) };
    const common = {
      success_url: member ? 'https://local-assets.com/billing?upgraded=1' : 'https://local-assets.com/?signup=success',
      cancel_url: member ? 'https://local-assets.com/billing' : 'https://local-assets.com/?signup=cancelled',
      ...(member ? { customer_email: member.email } : {}),
      billing_address_collection: 'required',
      metadata,
    };
    const feeItem = fee ? [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: Math.round(fee * 100), tax_behavior: 'exclusive', product_data: { name: `local / assets™ · ${plan.name} · sign-up` } } }] : [];
    let session;
    if (plan.price > 0) {
      // A monthly plan: Stripe subscription (plus any one-off sign-up fee on the first invoice)
      session = await createCheckout(stripe, { ...common, mode: 'subscription', allow_promotion_codes: true,
        line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: Math.round(plan.price * 100), tax_behavior: 'exclusive', recurring: { interval: 'month' }, product_data: { name: `local / assets™ · ${plan.name}` } } }, ...feeItem],
        subscription_data: { metadata } });
    } else if (fee) {
      // Pay as you go with a sign-up fee (the Trial Month): the fee now, and the card is kept for usage on the 1st
      session = await createCheckout(stripe, { ...common, mode: 'payment', allow_promotion_codes: true, customer_creation: 'always',
        line_items: feeItem, payment_intent_data: { setup_future_usage: 'off_session', metadata },
        invoice_creation: { enabled: true, invoice_data: { description: `local / assets™ · ${plan.name}`, metadata } } });
    } else {
      // Pay as you go: nothing to pay now, the card is saved for the usage charged on the 1st
      session = await createCheckout(stripe, { ...common, mode: 'setup', currency: 'gbp', customer_creation: 'always',
        setup_intent_data: { metadata, description: `local / assets™ · ${plan.name}: usage charged monthly` } });
    }
    return res.status(200).json({ url: session.url });
  } catch (e) {
    console.error('[create-checkout]', e.message);
    return res.status(502).json({ error: e.message });
  }
}
