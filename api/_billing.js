import Stripe from 'stripe';
import { blist as list } from './_brandstore.js';
import { getVenuesConfig, getMuxAuthForVenue } from './_venues.js';
import { Resend } from 'resend';
import { invoiceEmail, mailFrom, mailError, sendFromInbox } from './_emails.js';
import { withLock } from './_each-client.js';
import { redisClient } from './_redis.js';


// Usage-based billing: each venue's real usage of the services it runs on (Mux video, Vercel Blob
// files), priced at cost plus the local / assets margin, invoiced monthly through Stripe.

// Costs in GBP. Saved over in Redis (billing_rates) from the Billing page.
export const DEFAULT_RATES = {
  videoStorage: 0.01,      // per stored minute, per month (+ margin ≈ £120 per extra TB)
  videoDelivery: 0.0008,   // per minute streamed or downloaded
  videoDelivery4K: 0.0025, // per minute streamed or downloaded in 4K (Mux charges about 3.2× its 1080p price)
  videoEncoding: 0,        // per minute of new video (included)
  liveRecording: 0.04,     // per minute recorded from a camera (Mux live): charged on pay as you go only, plans include it
  fileStorage: 0.018,      // per GB of files, per month
  margin: 0.5,             // admin costs added on top of cost (50%): every usage price and the estimated invoice include it
  currency: 'gbp',
};

// What Mux charges local / assets, in US dollars, with Mux's own rows (Billing → Summary in the Mux dashboard).
// Per minute. From this organisation's Mux bill (October 2026) and mux.com/pricing; 1440p and 2160p estimated.
export const MUX_PRICES = {
  encode: {   // minutes of new video, by quality and resolution
    basic:   { 'audio-only': 0, '720p': 0, '1080p': 0, '1440p': 0, '2160p': 0 },
    plus:    { 'audio-only': 0.00167, '720p': 0.025, '1080p': 0.03125, '1440p': 0.0625, '2160p': 0.09375 },
    premium: { 'audio-only': 0.0025, '720p': 0.0375, '1080p': 0.046875, '1440p': 0.09375, '2160p': 0.140625 },
  },
  // Per minute stored, per month (prorated by the days it is kept), by quality and resolution; basic is priced as
  // plus. Mux's pricing page (mux.com/docs/pricing/overview), first tier. Mux takes 40% off after 30 days unwatched
  // and 60% after 90, which this leaves out, so the report shows the most it can be.
  storage: {
    plus:    { 'audio-only': 0.00024, '720p': 0.0024, '1080p': 0.003, '1440p': 0.0048, '2160p': 0.0096 },
    premium: { 'audio-only': 0.00024, '720p': 0.0036, '1080p': 0.0045, '1440p': 0.0072, '2160p': 0.0144 },
  },
  deliveryFree: 100000,    // minutes streamed free each month, across the whole Mux organisation
  delivery: 0.001,         // per minute streamed above that
  delivery4K: 0.0025,
  files: 0.023,            // Vercel Blob, per GB per month
  usdToGbp: 0.79,          // to compare with what we bill (in pounds)
};
const TIER_LABEL = { 'audio-only': 'Audio', '720p': '720p', '1080p': '1080p', '1440p': '1440p', '2160p': '4K' };
const QUALITY_LABEL = { basic: 'Basic', plus: 'Plus', premium: 'Premium' };
// usages: venueUsage() results. monthPart: share of the month so far (storage is charged by the day).
// freeLeft: free streaming minutes still to share out (the organisation's 100,000). Returns Mux's rows and the total.
export function muxCost(usages, monthPart = 1, freeLeft = MUX_PRICES.deliveryFree) {
  const P = MUX_PRICES, rows = {};
  const add = (key, label, qty, rate) => { const r = rows[key] || (rows[key] = { label, quantity: 0, cost: 0 }); r.quantity += qty; r.cost += qty * rate; };
  let delivered = 0, delivered4K = 0, gb = 0;
  for (const u of usages) {
    for (const [k, min] of Object.entries(u.muxEncode || {})) {
      const [kind, q, tier] = k.split(':');
      const rate = (P.encode[q] || P.encode.plus)[tier] ?? (P.encode[q] || P.encode.plus)['1080p'];
      add('enc:' + k, `Minutes encoded (${kind === 'live' ? 'Live' : 'VOD'}) · ${TIER_LABEL[tier] || tier} ${QUALITY_LABEL[q] || q}`, min, rate);
    }
    // Stored minutes by quality and resolution (older usage without the split: all at 1080p plus)
    const store = u.muxStore && Object.keys(u.muxStore).length ? u.muxStore : { 'plus:1080p': u.storedMinutes || 0 };
    for (const [k, min] of Object.entries(store)) {
      const [q, tier] = k.split(':'), t = P.storage[q] || P.storage.plus;
      add('stored', 'Minutes stored', min * monthPart, t[tier] ?? t['1080p']);
    }
    delivered += u.deliveredMinutes || 0; delivered4K += u.delivered4KMinutes || 0; gb += (u.fileBytes || 0) / 1e9;
  }
  const free = Math.min(delivered, Math.max(0, freeLeft)), paid = delivered - free, paid4K = Math.min(paid, delivered4K);
  add('streamed', 'Minutes streamed' + (free ? ` (${Math.round(free).toLocaleString('en-GB')} free)` : ''), delivered, 0);
  rows.streamed.cost = (paid - paid4K) * P.delivery + paid4K * P.delivery4K;
  add('files', 'Files (Brand Kit, thumbnails, watermarks), GB', gb, P.files * monthPart);
  const lines = Object.values(rows).map(r => ({ label: r.label, quantity: Math.round(r.quantity * 100) / 100, cost: Math.round(r.cost * 100) / 100 }))
    .sort((a, b) => b.cost - a.cost || a.label.localeCompare(b.label));
  return { lines, total: Math.round(lines.reduce((t, l) => t + l.cost, 0) * 100) / 100, freeUsed: free };
}

// Mux's daily usage report (Mux dashboard → Usage → Export CSV), read into each month it covers:
// what Mux charged, row by row like its Summary, and the plan credits it applied. Redis mux_report:<YYYY-MM>.
export function parseMuxReport(text) {
  const rows = [];
  for (const line of String(text || '').replace(/^﻿/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { cells.push(cur); cur = ''; } else cur += c;
    }
    cells.push(cur); rows.push(cells);
  }
  if (!rows.length || !/usage category/i.test(rows[0][0])) throw new Error('This is not a Mux usage report (its first column should be "Usage Category")');
  const days = rows[0].slice(1).map(d => { const t = Date.parse(d + ' UTC'); return isNaN(t) ? null : new Date(t); });
  const num = v => { const n = Number(String(v).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? n : 0; };
  const months = {};
  const month = d => (months[d.toISOString().slice(0, 7)] = months[d.toISOString().slice(0, 7)] || { rows: {}, through: null });
  const byName = {}; rows.slice(1).forEach(r => { byName[r[0].trim()] = r; });
  const sumFor = (name, key) => { const r = byName[name]; if (!r) return; r.slice(1).forEach((v, i) => { const d = days[i]; if (!d) return; const m = month(d); m.rows[key] = (m.rows[key] || 0) + num(v); if (num(v) && (!m.through || d > m.through)) m.through = d; }); };
  const lines = [];   // [cost row, minutes row, label]
  for (const name of Object.keys(byName)) {
    let m;
    if ((m = name.match(/^\$ Ingest (Basic|Plus|Premium) (720p|1080p|1440p|2160p|Audio)$/))) lines.push([name, `Mins Ingest ${m[1]} ${m[2]}`, `Minutes encoded · ${m[2] === 'Audio' ? 'Audio' : m[2] === '2160p' ? '4K' : m[2]} ${m[1]}`]);
    else if ((m = name.match(/^\$ (\w+) (Only )?Delivery Usage$/))) lines.push([name, name.replace(/^\$ /, 'Mins '), `Minutes streamed · ${m[1]}`]);
    else if (/^\$ (Standard|Cold) Storage Usage$/.test(name)) lines.push([name, name.replace(/^\$ /, 'Mins '), 'Minutes stored']);
    else if (/^\$ Plan Credits Usage$/.test(name)) lines.push([name, null, 'Plan credits']);
    // Totals of the rows above, and storage split by quality (a breakdown of the storage rows): not added again
    else if (/^\$ /.test(name) && !/^\$ (VOD|Live Stream) Ingest Usage$|^\$ Storage /.test(name)) lines.push([name, name.replace(/^\$ /, 'Mins '), name.replace(/^\$ /, '')]);
  }
  for (const [c, m, label] of lines) { sumFor(c, '$' + label); if (m && byName[m]) sumFor(m, '#' + label); }
  const out = {};
  for (const [key, m] of Object.entries(months)) {
    const labels = [...new Set(Object.keys(m.rows).map(k => k.slice(1)))];
    const ls = labels.map(l => ({ label: l, quantity: Math.round(m.rows['#' + l] || 0), cost: Math.round((m.rows['$' + l] || 0) * 100) / 100 }))
      .filter(l => l.cost || l.quantity).sort((a, b) => (a.label === 'Plan credits') - (b.label === 'Plan credits') || b.cost - a.cost);
    const credits = ls.filter(l => l.label === 'Plan credits').reduce((t, l) => t + l.cost, 0);
    const gross = ls.filter(l => l.label !== 'Plan credits').reduce((t, l) => t + l.cost, 0);
    if (!ls.length) continue;
    out[key] = { lines: ls, gross: Math.round(gross * 100) / 100, credits: Math.round(credits * 100) / 100, net: Math.round((gross + credits) * 100) / 100,
      through: m.through ? m.through.toISOString().slice(0, 10) : null };
  }
  if (!Object.keys(out).length) throw new Error('The report has no charges in it');
  return out;
}

// A client's own usage rates and margin (Billing → Usage rates, with the client chosen and its own rates on):
// saved over the standard ones. Redis billing_rates_acct:<slug>.
export const accountRatesKey = slug => `billing_rates_acct:${slug}`;
export async function readRates(redis, slug = null) {
  const base = await readStandardRates(redis);
  if (!slug) return base;
  const own = JSON.parse(await redis.get(accountRatesKey(slug)).catch(() => null) || 'null');
  return own ? { ...base, ...own, own: true } : base;
}
async function readStandardRates(redis) {
  try {
    const saved = JSON.parse(await redis.get('billing_rates') || '{}');
    // Once (19 Oct 2026): 50% admin costs on every usage price
    if (!(await redis.get('billing_rates_margin_v3'))) {
      saved.margin = 0.5;
      await redis.set('billing_rates', JSON.stringify(saved));
      await redis.set('billing_rates_margin_v3', new Date().toISOString());
    }
    // Once: storage above a plan's allowance moves to about £120 per TB (it was below Mux's own cost)
    if (saved.videoStorage != null && Number(saved.videoStorage) < DEFAULT_RATES.videoStorage && !(await redis.get('billing_rates_storage_v2'))) {
      saved.videoStorage = DEFAULT_RATES.videoStorage;
      await redis.set('billing_rates', JSON.stringify(saved));
      await redis.set('billing_rates_storage_v2', new Date().toISOString());
    }
    return { ...DEFAULT_RATES, ...saved };
  }
  catch { return { ...DEFAULT_RATES }; }
}

// Plans: a monthly price with usage included; usage above it is billed as overage
export const DEFAULT_PLANS = [
  { id: 'dj-trial', name: 'Free', price: 0, signupFee: 0, maxClips: 6, cameras: 0,
    included: { storedMinutes: 0, deliveredMinutes: 0, fileGB: 0 },
    features: ['Free to join, then pay as you go', 'local / assets™ mark on your clips', '6 vertical social clips per session', 'Brand Kit and watermark', 'Use your own camera: Sony, Canon, Nikon, DJI, GoPro and more', 'Distribution History', 'Usage charged to your card on the 1st'] },
  { id: 'starter-distribution', name: 'Starter', price: 2750, maxClips: 6, cameras: 0,
    included: { storedMinutes: 10000, deliveredMinutes: 25000, fileGB: 1000 },
    features: ['Camera available as an add-on', 'Content intake & quality control', 'Up to 8 events processed / month', '6 vertical clips per session', 'Brand Kit, thumbnails & watermark', '1 TB cloud storage'] },
  { id: 'liveset-distribution', name: 'Pro', price: 3500, maxClips: 12, cameras: 1,
    included: { storedMinutes: 20000, deliveredMinutes: 50000, fileGB: 2000 },
    features: ['1 camera included', 'Content intake & quality control', 'Up to 8 events processed / month', '12 vertical clips per session', 'Brand Kit, thumbnails & watermark', '2 TB cloud storage'] },
  { id: 'starter-creative', name: 'Creative & Production · Starter', price: 5500, maxClips: 12, cameras: 1,
    included: { storedMinutes: 50000, deliveredMinutes: 100000, fileGB: 5000 },
    features: ['1 camera included', 'Starlink Mini', '4K master recordings', 'HQ audio capture', '12 vertical clips per session', 'Brand Kit, thumbnails & watermark', '5 TB cloud storage'] },
  { id: 'liveset-creative', name: 'Live-Set', price: 7500, maxClips: 0, cameras: 2,
    included: { storedMinutes: 100000, deliveredMinutes: 500000, fileGB: 10000 },
    features: ['2 cameras included', 'Starlink Mini + Mac mini', '4K master recordings', 'HQ audio capture', 'Multi-camera auto-edit', 'Unlimited vertical clips per session', 'Brand Kit, thumbnails & watermark', 'Quarterly performance reports', '10 TB cloud storage'] },
];
// Storage per plan: 1 / 2 / 5 / 10 TB (1 TB ≈ 10,000 minutes of 4K in Mux), so Mux stays near 10% of each plan's price.
// Applied once to a plan list saved before the change, so Billing and invoices use the new allowances.
const STORAGE_V2 = {
  'starter-distribution': { storedMinutes: 10000, fileGB: 1000, label: '1 TB cloud storage' },
  'liveset-distribution': { storedMinutes: 20000, fileGB: 2000, label: '2 TB cloud storage' },
  'starter-creative': { storedMinutes: 50000, fileGB: 5000, label: '5 TB cloud storage' },
  'liveset-creative': { storedMinutes: 100000, fileGB: 10000, label: '10 TB cloud storage' },
};
async function upgradeSavedStorage(redis, list) {
  try {
    if (await redis.get('billing_plans_storage_v2')) return list;
    const out = list.map(x => {
      const u = STORAGE_V2[x.id]; if (!u) return x;
      return { ...x, included: { ...(x.included || {}), storedMinutes: u.storedMinutes, fileGB: u.fileGB },
        features: Array.isArray(x.features) ? x.features.map(f => /^\s*[\d.,]+\s*(GB|TB)\s+cloud storage\s*$/i.test(f) ? u.label : f) : x.features };
    });
    await redis.set('billing_plans', JSON.stringify(out));
    await redis.set('billing_plans_storage_v2', new Date().toISOString());
    return out;
  } catch { return list; }
}
// Distribution · Starter has no camera included: a camera is an add-on for a fee. Applied once to a saved plan list.
async function upgradeStarterCamera(redis, list) {
  try {
    if (await redis.get('billing_plans_camera_v3')) return list;
    const out = list.map(x => x.id !== 'starter-distribution' ? x : { ...x, cameras: 0,
      features: Array.isArray(x.features) ? x.features.map(f => /^\s*1 camera included\s*$/i.test(f) ? 'Camera available as an add-on' : f) : x.features });
    await redis.set('billing_plans', JSON.stringify(out));
    await redis.set('billing_plans_camera_v3', new Date().toISOString());
    return out;
  } catch { return list; }
}
// Every plan: clips counted per session, and Brand Kit, thumbnails & watermark included. Applied once to a saved list.
const BRAND_LINE = 'Brand Kit, thumbnails & watermark';
async function upgradePlanWording(redis, list) {
  try {
    if (await redis.get('billing_plans_wording_v4')) return list;
    const out = list.map(x => {
      if (!Array.isArray(x.features) || x.id === 'dj-trial') return x;
      let f = x.features.map(t => t.replace(/^(\S+) vertical(?: social)? clips(?: per (?:session|set))?$/i, '$1 vertical clips per session').replace(/^multi-camera auto edit(,\s*cut to the music)?$/i, 'Multi-camera auto-edit'))
        .filter(t => !/^(marketing thumbnails( & watermark)?|brand kit watermark|brand kit, thumbnails & watermark)$/i.test(t.trim()));
      const at = f.findIndex(t => /vertical clips per session$/.test(t));
      f.splice(at >= 0 ? at + 1 : f.length, 0, BRAND_LINE);
      return { ...x, features: f };
    });
    await redis.set('billing_plans', JSON.stringify(out));
    await redis.set('billing_plans_wording_v4', new Date().toISOString());
    return out;
  } catch { return list; }
}
// The Venue Trial Month gives the same as Distribution · Starter (its features, storage and clips); it keeps
// its own name and price. Applied once to the saved plan list.
async function upgradeVenueTrial(redis, list) {
  try {
    if (await redis.get('billing_plans_trial_v6')) return list;
    // A saved plan without its own feature list shows the built-in one, so copy that
    const def = DEFAULT_PLANS.find(x => x.id === 'starter-distribution');
    const saved = list.find(x => x.id === 'starter-distribution') || {};
    const starter = { ...def, ...saved, features: saved.features && saved.features.length ? saved.features : def.features, included: { ...def.included, ...(saved.included || {}) } };
    const out = list.map(x => !/venue\s*trial/i.test(String(x.name || '')) ? x : { ...x,
      features: [...starter.features], included: { ...starter.included }, maxClips: starter.maxClips, cameras: starter.cameras || 0 });
    await redis.set('billing_plans', JSON.stringify(out));
    await redis.set('billing_plans_trial_v6', new Date().toISOString());
    return out;
  } catch { return list; }
}
// The plans on the site (13 Nov 2026): Free (the Trial Month for a label or venue, £149 / £349 to join, see TRIAL_FEES),
// Artist / Label (Starter), Venue (Pro) and Live-Set on request. The old stand-alone Pay as you go and the separate
// DJ / Venue / Label Trial Month plans are removed once; an account on one of them moves to the Trial Month (dj-trial).
const OLD_PLAN = p => p.id !== 'dj-trial' && (p.id === 'payg' || /trial\s*month|pay\s*as\s*you\s*go/i.test(String(p.name || '')));
async function upgradeCurrentPlans(redis, list) {
  try {
    if (await redis.get('billing_plans_current_v8')) return list;
    const old = new Set(list.filter(OLD_PLAN).map(p => p.id));
    if (old.size) {
      for await (const batch of redis.scanIterator({ MATCH: 'billing_assign:*', COUNT: 500 })) {
        for (const key of [].concat(batch)) {
          for (const [field, raw] of Object.entries(await redis.hGetAll(key) || {})) {
            let a; try { a = JSON.parse(raw); } catch { continue; }
            if (!a || !old.has(a.plan)) continue;
            await redis.hSet(key, field, JSON.stringify({ ...a, plan: 'dj-trial', oldPlan: a.plan }));
            console.log('[billing] plan moved to the Trial Month', key, field, a.plan);
          }
        }
      }
    }
    const out = list.filter(p => !old.has(p.id));
    await redis.set('billing_plans', JSON.stringify(out));
    await redis.set('billing_plans_current_v8', new Date().toISOString());
    return out;
  } catch { return list; }
}
// Three plans (18 Oct 2026): Starter, Pro and Live-Set, without the Distribution / Creative & Production split.
// Their old names are renamed once; Creative & Production · Starter stays for anyone already on it, no longer offered.
const THREE_PLAN_NAMES = { 'starter-distribution': [/^distribution\s*·\s*starter$/i, 'Starter'], 'liveset-distribution': [/^distribution\s*·\s*pro$/i, 'Pro'], 'liveset-creative': [/^creative\s*&\s*production\s*·\s*live-set$/i, 'Live-Set'] };
async function upgradeThreePlans(redis, list) {
  try {
    if (await redis.get('billing_plans_three_v7')) return list;
    const out = list.map(x => { const r = THREE_PLAN_NAMES[x.id]; return r && r[0].test(String(x.name || '').trim()) ? { ...x, name: r[1] } : x; });
    await redis.set('billing_plans', JSON.stringify(out));
    await redis.set('billing_plans_three_v7', new Date().toISOString());
    return out;
  } catch { return list; }
}
// A Venue Trial plan gives what Starter gives (clips, Brand Kit, cameras) but no included usage: every set,
// upload, GB of storage and minute streamed is pay as you go, charged on the 1st. Kept in step with Starter;
// it keeps its own name and price.
function trialLikeStarter(list) {
  const starter = list.find(x => x.id === 'starter-distribution');
  if (!starter) return list;
  const feats = (starter.features || []).filter(f => !/cloud storage|events? processed|sets? (a|per) month|included/i.test(f));
  return list.map(x => !/venue\s*trial/i.test(String(x.name || '')) ? x : { ...x,
    features: [...feats, 'Pay as you go: every set, upload, GB of storage and stream charged on the 1st'],
    included: { storedMinutes: 0, deliveredMinutes: 0, fileGB: 0 }, maxClips: starter.maxClips, cameras: starter.cameras || 0 });
}
// Monthly plans by account type: what each pays and what it includes, by sets (or events) a month and the
// video it keeps. Venues pay the list price; record labels and artists have their own prices and allowances
// (TYPE_PRICE, TYPE_PLAN). Storage above the allowance is charged on the 1st, a set above it as usage.
// Applied at checkout, on plan changes, on invoices, the billing page and the pricing page (index.html).
// Plans with hardware we buy (Live-Set: cameras, Mac mini, Starlink Mini) run for at least 12 months
// Pro too when it includes a camera (record labels and managements; artists and venues add one for £149 a month)
export const MIN_TERM_PLANS = ['liveset-creative'];
export const MIN_TERM_TYPES = { 'liveset-distribution': ['label', 'management', 'venue'] };   // Pro with its included camera
export const commitEndFor = (planId, type) => MIN_TERM_PLANS.includes(planId) || (MIN_TERM_TYPES[planId] || []).includes(type || 'venue')
  ? new Date(Date.now() + 365 * 86400e3).toISOString().slice(0, 10) : '';
export const TYPE_FACTOR = { venue: 1, label: 0.5, artist: 0.25 };
// Set prices that replace the rule for one plan and type (planId → type → £ a month)
// Pricing of 3 Nov 2026: one plan per buyer on the site (OFFERED). Artist £29 (or Free), Label £499, Venue £995
// with a camera; Live-Set on request. Subscribers before it keep the price their Stripe subscription was made at.
export const TYPE_PRICE = {
  'starter-distribution': { artist: 29, label: 499 },
  'liveset-distribution': { artist: 199, label: 1299, venue: 995 },
  'liveset-creative': { artist: 895, label: 1995 },
};
// The plan each buyer is offered on the site, by its name for that buyer; the rest are on request
// The Trial Month's join fee by account type: free for an artist (the Free plan), £149 record label, £349 venue
export const TRIAL_FEES = { artist: 0, label: 149, management: 149, venue: 349 };
// The trial is by invite. "Get invited" on the home page: id → { id, first, last, email, type, at, status: pending | accepted | declined, code }
export const TRIAL_REQUESTS_KEY = 'la_trial_requests';
// Accepted requests: each person's own trial link code → { id, email, name, type }
export const TRIAL_INVITES_KEY = 'la_trial_invites';
export const OFFERED = { artist: ['dj-trial', 'starter-distribution'], label: ['starter-distribution'], management: ['starter-distribution'], venue: ['liveset-distribution'] };
export const TYPE_NAME = { 'dj-trial': { artist: 'Free', label: 'Label Trial Month', management: 'Label Trial Month', venue: 'Venue Trial Month' }, 'starter-distribution': { artist: 'Artist', label: 'Label', management: 'Label' }, 'liveset-distribution': { venue: 'Venue' } };
// Free: an artist on the Trial Month who joined without a fee. Their clips carry the local / assets™ mark
// (api/_watermark.js); any monthly plan, or a Trial Month paid for before Free existed, doesn't.
export async function isFreePlan(redis, slug) {
  const a = (await readAssignments(redis, slug).catch(() => ({}))).venue;
  return a?.plan === 'dj-trial' && !(Number(a.trialFee) > 0);
}
// What each plan includes by type: sets (events for a venue) a month, 0 = unlimited; the video it keeps
// (stored minutes), minutes streamed and GB of files. Venues keep the plan's own allowances. The Artist plan also
// records from one camera (cameraSlots, api/cameras.js) for up to 12 hours a month (recordedMinutes); camera
// recording above that is added to the monthly invoice (priceUsage). Live recording is most of what a set costs us.
export const TYPE_PLAN = {
  'starter-distribution': { venue: { sets: 8 }, label: { sets: 12, storedMinutes: 6000, deliveredMinutes: 15000, fileGB: 300 }, artist: { sets: 4, storedMinutes: 2000, deliveredMinutes: 5000, fileGB: 100, cameraSlots: 1, recordedMinutes: 720 } },
  'liveset-distribution': { venue: { sets: 16 }, label: { sets: 24, storedMinutes: 15000, deliveredMinutes: 40000, fileGB: 750 }, artist: { sets: 8, storedMinutes: 6000, deliveredMinutes: 15000, fileGB: 300 } },
  'liveset-creative': { venue: { sets: 0 }, label: { sets: 30, storedMinutes: 50000, deliveredMinutes: 200000, fileGB: 3000 }, artist: { sets: 12, storedMinutes: 20000, deliveredMinutes: 60000, fileGB: 1000 } },
};
const hours = min => Math.round(min / 60).toLocaleString('en-GB');
// Who an account can upload for, by type and plan: an artist account is one artist (any labels and venues);
// a record label is one label with up to N artists, on any venue; a venue is one venue with up to N artists
// and M labels. Infinity = no limit. Management companies follow labels. Checked in api/brand.js.
const LIMIT_PLAN = id => ({ 'starter-distribution': 'starter', 'liveset-distribution': 'pro', 'starter-creative': 'pro', 'liveset-creative': 'liveset' }[id] || 'trial');
// Team seats: people who sign in to the whole account (Team → Team members) besides the emails it was set up with.
// The Trial Month has 2; every paid plan 5, and more at £5 a month each, a second item on the plan's subscription
// (moving on from the Trial Month is how a trial account gets more)
export const SEAT_PRICE = 5;
export const SEATS_KEY = 'la_team_seats';   // slug → extra seats bought
export const seatsIncluded = planId => LIMIT_PLAN(planId) === 'trial' ? 2 : 5;
export const isSeatItem = i => i?.price?.metadata?.la === 'team-seat';
// The subscription item that is the plan itself (not its extra seats)
export const planItemOf = sub => (sub?.items?.data || []).find(i => !isSeatItem(i)) || null;
export const OWNER_LIMITS = {
  artist: { artist: { trial: 0, starter: 0, pro: 0, liveset: 0 }, label: { trial: Infinity, starter: Infinity, pro: Infinity, liveset: Infinity }, venue: { trial: Infinity, starter: Infinity, pro: Infinity, liveset: Infinity } },
  // The Label plan (4K PRO) invites as many as the Venue plan: 30 artists and 10 record labels
  label: { artist: { trial: 5, starter: 30, pro: 30, liveset: 40 }, label: { trial: 0, starter: 10, pro: 10, liveset: 10 }, venue: { trial: Infinity, starter: Infinity, pro: Infinity, liveset: Infinity } },
  venue: { artist: { trial: 5, starter: 15, pro: 30, liveset: Infinity }, label: { trial: 0, starter: 5, pro: 10, liveset: Infinity }, venue: { trial: 0, starter: 0, pro: 0, liveset: 0 } },
};
// How many artists, labels or venues (kind) this type of account can add on this plan
export function ownerLimit(type, planId, kind) {
  const t = OWNER_LIMITS[type === 'management' ? 'label' : type] || OWNER_LIMITS.venue;
  return t[kind]?.[LIMIT_PLAN(planId)] ?? Infinity;
}
// Every line of a plan: a short title, then what it means underneath (the second line, smaller), as Free shows it
function whoLine(type, planId) {
  const n = v => v === Infinity ? 'unlimited' : 'up to ' + v;
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  if (type === 'artist') return 'One artist\nWork with any number of venues and record labels';
  if (type === 'label' || type === 'management') { const ll = ownerLimit(type, planId, 'label'); return `${type === 'management' ? 'One management company' : 'One record label'}\n${cap(n(ownerLimit(type, planId, 'artist')))} artists${ll ? ` and ${n(ll)} record labels` : ''}, filmed at any venue`; }
  const a = ownerLimit('venue', planId, 'artist'), l = ownerLimit('venue', planId, 'label');
  if (!l) return `One venue\n${cap(n(a))} artists`;   // the Trial Month: artists only; record labels come with the plan
  if (a === Infinity && l === Infinity) return 'One venue\nUnlimited artists and record labels';
  return `One venue\n${cap(n(a))} artists and ${n(l)} record labels`;
}
// 4K PRO: the plans sold with 4K full resolution (the Venue plan and the Label plan). Marketing only: 4K itself is
// turned on per account in Accounts (api/_video-quality.js)
export function isPro4K(planId, type) {
  const ty = type === 'management' ? 'label' : type || 'venue';
  return (planId === 'liveset-distribution' && ty === 'venue') || (planId === 'starter-distribution' && ty === 'label');
}
// What each plan gives, in plain words, for this kind of account. Artists add a camera separately on Pro and
// get one camera on Live-Set; venues, labels and managements get the cameras the plan comes with.
// How long sets are kept (Billing → Keep sets, api/_retention.js): on the plan cards only while it's on, so they
// never say more than happens. Set by whoever builds the cards from the saved settings (api/plans.js, api/billing.js)
let KEEP_WINDOW = null;
export function useKeepWindow(s) { KEEP_WINDOW = s && s.mode === 'on' ? { angleDays: s.angleDays, setMonths: s.setMonths } : null; }
const keptFor = () => KEEP_WINDOW ? `Your sets are kept for ${KEEP_WINDOW.setMonths} months, the separate camera angles for ${KEEP_WINDOW.angleDays} days after the edit` : '';
function planFeatures(planId, type, t, included, name) {
  const artist = type === 'artist', venue = type === 'venue';
  const sets = !t ? '' : t.sets === 0
    ? (venue ? 'Unlimited events\nEvery event on your calendar is recorded' : 'Unlimited sets\nEvery set is recorded in full and kept in your account')
    : venue ? `Up to ${t.sets} events a month\nEach event on your calendar is recorded from start to finish`
    : t.recordedMinutes ? `Up to ${t.sets} sets a month\nUp to ${hours(t.recordedMinutes)} hours recorded from one camera. Above that, the extra is added to your monthly invoice`
    : `Up to ${t.sets} sets a month\nEach set is recorded in full and kept in your account`;
  const space = `Room for about ${hours(included.storedMinutes || 0)} hours of sets\n${KEEP_WINDOW ? keptFor() + '. ' : 'Your full sets are kept safe. '}If you go over, the extra is added to your monthly invoice`;
  const keep = KEEP_WINDOW ? [`Kept for ${KEEP_WINDOW.setMonths} months\n${keptFor()}. Download anything you want to keep longer`] : [];
  const brand = 'Your Brand Kit\nYour logo, animations and fonts on the watermark and thumbnail of every clip';
  const clips = n => `${n} vertical clips from every set\nShort videos cut from your set, ready to post on Instagram, TikTok and YouTube Shorts`;
  const k4 = isPro4K(planId, type) ? ['Recorded and delivered in 4K\nYour sets and clips in full 4K resolution, sharp on any screen'] : [];
  // The cameras named: everyday ones for an artist, the ones used at events and venues for labels and venues
  const camKinds = artist ? 'Connect a Sony, Canon, Nikon, DJI, GoPro and more' : 'Connect a PTZ camera (OBSBOT, BirdDog, Panasonic), a Blackmagic, a Sony FX and more';
  const ownCam = `Use your own camera\n${camKinds}`;
  const rentCam = `Use your own camera, or rent ours\n${camKinds}, or rent one of ours for £149 a month (12-month minimum)`;
  // Our a™ audio interface (la-atm.js): included with the paid Venue and Label plans, more for £55 each; artists buy theirs for £55
  const atm = artist ? ['Our a™ audio interface for £55\nThe mixer’s sound recorded as every set’s HQ audio'] : ['Our a™ audio interface included\nThe mixer’s sound recorded as every set’s HQ audio. More for £55 each'];
  const who = whoLine(type, planId);
  // Every account: venues and labels (and managements) give their artists access, invited by email (api/brand.js) or
  // signing up themselves; one sign-in then reaches every account they're on (switch-venue.js)
  const access = artist ? 'One account for every gig\nWhen a venue or label invites you, their recordings of your sets show up here'
    : venue ? 'Invite your DJs\nSend an invite by email. Each DJ sees the sets from your nights in their own account'
    : 'Invite your artists\nSend an invite by email. Each artist sees all their sets in their own account';
  const payg = 'Nothing to pay to join\nNo monthly fee. What you use in the month is charged to your card on the 1st of the next one';
  if (planId === 'dj-trial' && type === 'artist') return [
    who,
    payg,
    'Your own @username\nVenues and labels find you by it. Accept their invite and every set they film of you lands in your account',
    clips(ARTIST_FREE_CLIPS),
    brand,
    ownCam,
    ...keep,
  ];
  if (planId === 'dj-trial' || /venue\s*trial/i.test(String(name || ''))) return [
    who,
    'No monthly fee\nAfter the joining fee, what you use in the month is charged to your card on the 1st of the next one',
    access,
    clips(6),
    brand,
    ownCam,
    ...keep,
  ];
  if (planId === 'starter-distribution') return [who, sets, access, clips(6), ...k4, brand, space, artist ? rentCam + '. We set it up for you' : rentCam, ...atm];
  // Pro: artists and venues add our PTZ camera for £149 a month; record labels get one included
  if (planId === 'liveset-distribution') return [who, sets, access, clips(12), ...k4, brand, space, artist ? rentCam + '. We set it up for you' : rentCam, ...atm];
  if (planId === 'liveset-creative') return [who, sets, access, 'Unlimited vertical clips from every set\nShort videos cut from your set, ready to post on Instagram, TikTok and YouTube Shorts',
    'Multi-camera auto-edit\nThe full set edited from every camera, in 4K with HQ audio', brand, space,
    artist ? '1 PTZ camera, Starlink Mini and Mac mini\nSet up for you and controlled from Camera Control. Add a second camera for £149 a month (12-month minimum)'
      : '2 PTZ cameras, Starlink Mini and Mac mini\nSet up for you and controlled from Camera Control. 12-month minimum on the monthly plan',
    'Quarterly performance reports\nHow your sets and clips did, every three months'];
  return null;
}
export function priceForType(price, type, planId) {
  if (type === 'management') type = 'label';   // a management company is priced like a record label
  const set = planId && TYPE_PRICE[planId] && TYPE_PRICE[planId][type];
  if (set && price > 0) return set;
  const f = TYPE_FACTOR[type];
  if (!(price > 0) || !f || f === 1) return price;
  return Math.round(price * f / 5) * 5;
}
// The plans as the site sells them: a plan for one kind of account (Free is the artist's Trial Month). Their prices,
// join fees, usage and clips are edited on the Billing page (Plans) and kept on the plan as types[type], over the
// built-in TYPE_PRICE, TYPE_PLAN and TRIAL_FEES. Every other plan is on request, at its own price.
export const SITE_PLANS = [['dj-trial', 'artist'], ['starter-distribution', 'artist'], ['dj-trial', 'label'], ['starter-distribution', 'label'], ['dj-trial', 'venue'], ['liveset-distribution', 'venue']];
const USAGE = ['storedMinutes', 'deliveredMinutes', 'fileGB'];
export function planForType(plan, type) {
  if (!plan) return plan;
  type = type || 'venue';
  const ty = type === 'management' ? 'label' : type;
  const o = plan.types?.[ty] || {};
  const t = TYPE_PLAN[plan.id]?.[ty];
  const included = { ...(plan.included || {}) };
  for (const k of USAGE) { if (t && t[k] != null) included[k] = t[k]; if (o[k] != null) included[k] = o[k]; }
  if (t?.recordedMinutes != null) included.recordedMinutes = t.recordedMinutes;
  const features = planFeatures(plan.id, type, t, included, plan.name) || plan.features;
  const cameras = type === 'artist' ? ({ 'liveset-distribution': 0, 'liveset-creative': 1 }[plan.id] ?? plan.cameras)
    : type === 'venue' && plan.id === 'liveset-distribution' ? Math.max(1, plan.cameras || 0) : plan.cameras;
  const name = o.name || TYPE_NAME[plan.id]?.[type] || plan.name;
  const maxClips = o.maxClips != null ? o.maxClips : plan.id === 'dj-trial' && ty === 'artist' ? ARTIST_FREE_CLIPS : plan.maxClips;
  const signupFee = o.signupFee != null ? o.signupFee : plan.id === 'dj-trial' && TRIAL_FEES[ty] != null ? TRIAL_FEES[ty] : (plan.signupFee || 0);
  if (plan.id === 'dj-trial' || !(plan.price > 0 || o.price > 0)) return { ...plan, name, features, included, maxClips, signupFee, price: 0, pro4k: false };
  return { ...plan, name, price: o.price != null ? o.price : priceForType(plan.price, type, plan.id), signupFee, included, features, cameras, maxClips, setsPerMonth: t ? t.sets : undefined, cameraSlots: t?.cameraSlots || 0, pro4k: isPro4K(plan.id, type) };
}
export async function readPlansRaw(redis) {
  // The Trial Month is always offered, even when the saved plan list predates it
  const withPayg = list => [...DEFAULT_PLANS.filter(d => d.id === 'dj-trial' && !list.some(p => p.id === d.id)), ...list];
  try { let p = JSON.parse(await redis.get('billing_plans') || 'null'); if (Array.isArray(p) && p.length) p = await upgradeCurrentPlans(redis, await upgradeThreePlans(redis, await upgradeVenueTrial(redis, await upgradePlanWording(redis, await upgradeStarterCamera(redis, await upgradeSavedStorage(redis, p)))))); return Array.isArray(p) && p.length ? withPayg(p.map(x => { const d = DEFAULT_PLANS.find(z => z.id === x.id) || {}; return { ...x, signupFee: x.signupFee != null ? x.signupFee : (d.signupFee || 0), features: (x.features && x.features.length ? x.features : d.features), cameras: x.cameras != null ? x.cameras : (d.cameras || 0), maxClips: x.maxClips != null ? x.maxClips : (d.maxClips != null ? d.maxClips : 5) }; })) : DEFAULT_PLANS; }
  catch { return DEFAULT_PLANS; }
}
export async function readPlans(redis) { return trialLikeStarter(await readPlansRaw(redis)); }
export function cleanPlans(list) {
  return (Array.isArray(list) ? list : []).slice(0, 30).map((p, i) => {
    const name = String(p?.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
    const num = v => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
    const id = String(p?.id || '').replace(/[^a-z0-9-]/g, '').slice(0, 40) || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `plan-${i + 1}`;
    const types = {};
    for (const ty of ['artist', 'label', 'venue']) { const o = p?.types?.[ty]; if (!o || typeof o !== 'object') continue; const c = {}; if (String(o.name || '').trim()) c.name = String(o.name).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60); for (const k of ['price', 'signupFee', ...USAGE]) if (o[k] != null && o[k] !== '') c[k] = num(o[k]); if (o.maxClips != null && o.maxClips !== '') c.maxClips = Math.min(60, Math.max(0, Math.round(num(o.maxClips)))); if (Object.keys(c).length) types[ty] = c; }
    return name ? { id, name, ...(Object.keys(types).length ? { types } : {}), price: num(p.price), signupFee: num(p.signupFee), maxClips: Math.min(60, Math.max(0, Math.round(num(p.maxClips)))), cameras: Math.round(num(p.cameras)), features: Array.isArray(p.features) ? p.features.map(f => String(f).replace(/[<>]/g, '').slice(0, 80)).filter(Boolean).slice(0, 14) : undefined, included: { storedMinutes: num(p.included?.storedMinutes), deliveredMinutes: num(p.included?.deliveredMinutes), fileGB: num(p.included?.fileGB) } } : null;
  }).filter(Boolean);
}

// Kit expenses (admin): the hardware we supply to a client (cameras, cables, Starlink, a Mac…), one row per item
// with the account it went to, what it cost us each and how many. Saved over in Redis (billing_kit) from the Billing page.
// cost null = not entered yet; slug '' = not given to an account yet. Rows saved before 13 Nov 2026 had a quantity
// per plan (Pro, Live-Set) instead of an account: they come back with no account and a quantity of 1.
export const DEFAULT_KIT = [
  { id: 'camera', slug: '', name: 'OBSBOT Tail 2 camera', cost: null, qty: 1 },
  { id: 'usb-cable', slug: '', name: 'Fibre optic USB-C cable, 9 m (GeoHN.G)', cost: 65.99, qty: 1 },
  { id: 'rolling-case', slug: '', name: 'Rolling hard case, pick-and-pluck foam (Reflex)', cost: 109.99, qty: 1 },
];
export async function readKit(redis) {
  try { const saved = JSON.parse(await redis.get('billing_kit') || 'null'); if (Array.isArray(saved)) return cleanKit(saved); } catch {}
  return DEFAULT_KIT;
}
export function cleanKit(list) {
  return (Array.isArray(list) ? list : []).slice(0, 200).map((k, i) => {
    const name = String(k?.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
    const c = k?.cost === '' || k?.cost == null ? null : Number(k.cost);
    const n = typeof k?.qty === 'object' ? 1 : Number(k?.qty);
    const slug = String(k?.slug || '').slice(0, 80);
    const id = String(k?.id || '').replace(/[^a-z0-9-]/g, '').slice(0, 40) || `item-${Date.now().toString(36)}-${i + 1}`;
    return name ? { id, slug, name, cost: Number.isFinite(c) && c >= 0 ? Math.round(c * 100) / 100 : null, qty: Number.isFinite(n) && n >= 1 ? Math.min(99, Math.round(n)) : 1 } : null;
  }).filter(Boolean);
}

// Running costs (admin): the services the platform runs on, what each is for and what it costs us a month.
// Saved over in Redis (billing_running) from the Billing page. cost null = not entered yet; cur = the bill's currency.
// auto: worked out on the page instead of typed (mux: this month's Mux usage; stripe: this month's Stripe fees).
export const DEFAULT_RUNNING = [
  { id: 'vercel', name: 'Vercel (Pro)', use: 'Hosting: the website, the app, every function and the crons, plus file storage (Blob)', how: '$20 a month for the Pro seat, with $20 of usage included; usage beyond it is added. 13 Oct–30 Oct: $43.29 ($20.64 of it builds)', cost: 45, cur: 'usd', auto: '' },
  { id: 'mux', name: 'Mux', use: 'Video: camera live streams, recordings, encoding, storage and streaming of every session', how: 'Pay as you go, per minute encoded, stored and watched (100,000 minutes watched free a month)', cost: null, cur: 'usd', auto: 'mux' },
  { id: 'upstash', name: 'Upstash Redis (London)', use: 'Database: accounts, sessions, calendars, billing and settings', how: 'Pay as you go through Vercel: $0.20 per 100,000 commands and $0.25 per GB stored. See the Upstash console for the month', cost: null, cur: 'usd', auto: '' },
  { id: 'resend', name: 'Resend', use: 'Email: sign-in, welcome and access emails, invoices, the Inbox and its reply agent', how: 'Free up to 3,000 emails a month (100 a day); Pro is $20 a month for 50,000', cost: null, cur: 'usd', auto: '' },
  { id: 'stripe', name: 'Stripe', use: 'Card payments, subscriptions and invoices', how: 'Per payment: UK cards 1.5% + 20p, European 2.5% + 20p, others 3.25% + 20p; subscriptions add 0.7% (Billing)', cost: null, cur: 'gbp', auto: 'stripe' },
  { id: 'domain', name: 'Domain local-assets.com (Namecheap)', use: 'The address of the website and of every email', how: 'Renewed once a year: enter the yearly price divided by 12', cost: null, cur: 'usd', auto: '' },
  { id: 'free', name: 'GitHub, Google account, SoundCloud and YouTube', use: 'The code, the info@ Google sign-in, and posting sets to SoundCloud and YouTube', how: 'Free', cost: 0, cur: 'gbp', auto: '' },
];
export async function readRunning(redis) {
  try { const saved = JSON.parse(await redis.get('billing_running') || 'null'); if (Array.isArray(saved)) return saved; } catch {}
  return DEFAULT_RUNNING;
}
export function cleanRunning(list) {
  const txt = (v, n) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
  return (Array.isArray(list) ? list : []).slice(0, 40).map((k, i) => {
    const name = txt(k?.name, 80);
    const c = k?.cost === '' || k?.cost == null ? null : Number(k.cost);
    const id = String(k?.id || '').replace(/[^a-z0-9-]/g, '').slice(0, 40) || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `service-${i + 1}`;
    return name ? { id, name, use: txt(k.use, 160), how: txt(k.how, 240), cost: Number.isFinite(c) && c >= 0 ? Math.round(c * 100) / 100 : null,
      cur: k.cur === 'gbp' ? 'gbp' : 'usd', auto: ['mux', 'stripe'].includes(k.auto) ? k.auto : '' } : null;
  }).filter(Boolean);
}
// What Stripe has taken in fees this month (payments, refunds and its Billing fee), in pounds
export async function stripeFeesThisMonth(stripe) {
  const { start } = monthRange();
  let pence = 0;
  for await (const t of stripe.balanceTransactions.list({ created: { gte: Math.floor(start / 1000) }, limit: 100 })) {
    if (t.currency !== 'gbp') continue;
    pence += t.type === 'stripe_fee' ? -t.amount : (t.fee || 0);
  }
  return Math.round(pence) / 100;
}

// Who an invoice is for: the venue itself ("venue") or one of its artists ("artist:ARTIST NAME")
export const assignKey = slug => `billing_assign:${slug}`;   // hash target → JSON { plan, email, name, monthly }
export async function readAssignments(redis, slug) {
  const raw = await redis.hGetAll(assignKey(slug));
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) { try { out[k] = JSON.parse(v); } catch {} }
  return out;
}
// How many vertical clips a session of this account may have (its plan's limit, 5 without a plan; 3 for an artist on Free)
export const ARTIST_FREE_CLIPS = 3;
export async function planMaxClips(redis, slug) {
  const plan = await readPlan(redis, slug, 'venue').catch(() => null);
  const def = DEFAULT_PLANS.find(d => d.id === plan?.id);
  const typed = plan ? planForType(plan, await accountTypeOf(redis, slug).catch(() => 'venue')) : null;
  const n = typed && typed.maxClips != null ? Number(typed.maxClips) : def ? def.maxClips : 5;
  return n === 0 ? 60 : Math.min(60, Math.max(1, n || 5));   // 0 = unlimited (up to 60 a session)
}
// The multi-camera edit comes with Live-Set and Enterprise: Live-Set itself, any plan named Enterprise, or a plan
// whose features list it (a custom plan made in Billing). local / assets' own account can always use it.
// Admin → Accounts → Auto edit turns it on or off for one account whatever its plan (multicam_auto: slug → on/off).
export const MULTICAM_PLANS = ['liveset-creative'];
export const MULTICAM_SWITCH_KEY = 'multicam_auto';
export async function multicamByPlan(redis, slug) {
  if (slug === (process.env.BILLING_ADMIN_VENUE || 'local-assets-admin')) return true;
  const plan = await readPlan(redis, slug, 'venue').catch(() => null);
  if (!plan) return false;
  return MULTICAM_PLANS.includes(plan.id) || /enterprise/i.test(String(plan.name || plan.id))
    || (plan.features || []).some(f => /multi-?camera/i.test(String(f)));
}
export async function canMulticam(redis, slug) {
  const set = await redis.hGet(MULTICAM_SWITCH_KEY, slug).catch(() => null);
  if (set === 'on' || set === 'off') return set === 'on';
  return multicamByPlan(redis, slug);
}
export async function readPlan(redis, slug, target = 'venue') {
  const a = (await readAssignments(redis, slug))[target];
  if (!a?.plan) return null;
  return (await readPlans(redis)).find(p => p.id === a.plan) || null;
}

const muxGet = (auth, path) => fetch('https://api.mux.com' + path, { headers: { Authorization: auth }, signal: AbortSignal.timeout(20000) })
  .then(async r => { const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b?.error?.messages?.[0] || `Mux ${r.status}`); return b; });

export function monthRange(d = new Date()) {
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { start, end, label: new Date(start).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }), key: new Date(start).toISOString().slice(0, 7) };
}

// Usage for one venue in [start, end): video minutes stored, streamed and added, and GB of files
const artistOfAsset = a => {
  const pt = String(a.passthrough || '').trim();
  try { const o = JSON.parse(pt); if (o && o.artist) return String(o.artist).toUpperCase().trim(); } catch {}
  return pt.split(' // ')[0].toUpperCase().trim();
};
const slugify = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

// Artists with sessions in this venue's Cloud Storage
export async function venueArtists(auth) {
  const names = new Set();
  if (!auth) return [];
  for (let page = 1; page <= 30; page++) {
    const b = await muxGet(auth, `/video/v1/assets?limit=100&page=${page}`);
    for (const a of b.data || []) { const n = artistOfAsset(a); if (n && n.length < 60 && !/^[a-z0-9]{20,}$/i.test(n)) names.add(n); }
    if ((b.data || []).length < 100) break;
  }
  return [...names].sort();
}

// Usage day by day, for the usage chart: video minutes stored at the end of each day and minutes
// streamed that day. Finished days are cached (Mux reports streaming up to about 12 hours ago).
export async function usageByDay(redis, slug, auth, { from, to }, artist = null, label = null) {
  const DAY = 86400e3;
  const days = [];
  for (let t = from; t < to; t += DAY) days.push({ start: t, stored: 0, delivered: 0 });
  const only = artist ? String(artist).toUpperCase().trim() : null;
  // Files (Brand Kit, thumbnails, watermarked clips), counted exactly as venueUsage does, with their upload times
  const files = [];
  const prefixes = label ? [`brand/${slug}/label-${slugify(label)}/`] : only ? [`brand/${slug}/artist-${slugify(only)}/`] : [`brand/${slug}/`, `thumbnails/${slug}/`, `watermarks/${slug}/`];
  for (const prefix of prefixes) {
    let cursor;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      for (const b of page.blobs) files.push({ at: new Date(b.uploadedAt).getTime() || 0, bytes: b.size || 0 });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
  if (!auth || label) return { days, notes: [], vids: [], files };
  const notes = [], vids = [], ids = new Set();
  try {
    for (let page = 1; page <= 30; page++) {
      const b = await muxGet(auth, `/video/v1/assets?limit=100&page=${page}`);
      for (const a of b.data || []) {
        if (a.status !== 'ready') continue;
        if (only && artistOfAsset(a) !== only) continue;
        ids.add(a.id);
        vids.push({ at: Number(a.created_at) * 1000, min: (Number(a.duration) || 0) / 60 });
      }
      if ((b.data || []).length < 100) break;
    }
  } catch (e) { notes.push('Video usage unavailable: ' + e.message); return { days, notes, vids: [], files }; }
  for (const d of days) d.stored = vids.reduce((s, v) => s + (v.at < d.start + DAY ? v.min : 0), 0);
  const reported = Math.floor((Date.now() - 12.5 * 3600e3) / 3600e3) * 3600e3;
  const key = d => `usage_day2:${slug}:${only || '*'}:${new Date(d.start).toISOString().slice(0, 10)}`;
  const queue = days.filter(d => d.start < reported);
  const work = async () => {
    while (queue.length) {
      const d = queue.shift(), end = Math.min(d.start + DAY, reported), done = end === d.start + DAY;
      if (done) { const c = await redis.get(key(d)); if (c !== null) { d.delivered = Number(c) || 0; continue; } }
      try {
        let sec = 0;
        for (let page = 1; page <= 20; page++) {
          const b = await muxGet(auth, `/video/v1/delivery-usage?limit=100&page=${page}&timeframe[]=${Math.floor(d.start / 1000)}&timeframe[]=${Math.floor(end / 1000)}`);
          for (const r of b.data || []) if (!only || ids.has(r.asset_id)) sec += Number(r.delivered_seconds) || 0;
          if ((b.data || []).length < 100) break;
        }
        d.delivered = sec / 60;
        if (done) await redis.set(key(d), String(d.delivered), { EX: 400 * 86400 });
      } catch (e) { if (!notes.length) notes.push('Some streaming figures are unavailable: ' + e.message); }
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  return { days, notes, vids, files };
}

export async function venueUsage(slug, auth, { start, end }, artist = null, label = null) {
  const only = artist ? String(artist).toUpperCase().trim() : null;
  if (label) auth = null;   // a record label is billed for its brand kit files only
  const ids = new Set();
  const usage = { storedMinutes: 0, newMinutes: 0, liveMinutes: 0, liveVideoMinutes: 0, muxStore: {}, deliveredMinutes: 0, delivered4KMinutes: 0, fileBytes: 0, videos: 0, notes: [], muxEncode: {} };
  if (auth) {
    // Mux keys that no longer work (environment deleted or keys revoked): bill no video usage, say why
    try { await muxGet(auth, '/video/v1/assets?limit=1&page=1'); }
    catch (e) { usage.notes.push('Video usage unavailable: Mux refused this account\'s keys (' + e.message + ')'); auth = null; }
  }
  if (auth) {
    for (let page = 1; page <= 30; page++) {
      const b = await muxGet(auth, `/video/v1/assets?limit=100&page=${page}`);
      for (const a of b.data || []) {
        if (a.status !== 'ready') continue;
        if (only && artistOfAsset(a) !== only) continue;
        ids.add(a.id);
        const min = (Number(a.duration) || 0) / 60;
        usage.storedMinutes += min; usage.videos++;
        {
          const sq = (({ baseline: 'basic', smart: 'plus' })[a.encoding_tier] || a.video_quality) === 'premium' ? 'premium' : 'plus';
          const st = a.resolution_tier || (a.max_stored_resolution === 'Audio only' ? 'audio-only' : '1080p');
          usage.muxStore[`${sq}:${st}`] = (usage.muxStore[`${sq}:${st}`] || 0) + min;
        }
        const created = Number(a.created_at) * 1000;
        if (created >= start && created < end) {
          usage.newMinutes += min; if (a.live_stream_id) { usage.liveMinutes += min; if (a.max_stored_resolution !== 'Audio only') usage.liveVideoMinutes += min; }
          // For Mux's own cost: VOD or live, its quality and resolution
          const q = ({ baseline: 'basic', smart: 'plus' })[a.encoding_tier] || a.video_quality || 'plus';
          const tier = a.resolution_tier || (a.max_stored_resolution === 'Audio only' ? 'audio-only' : '1080p');
          const k = `${a.live_stream_id ? 'live' : 'vod'}:${q}:${tier}`;
          usage.muxEncode[k] = (usage.muxEncode[k] || 0) + min;
        }
      }
      if ((b.data || []).length < 100) break;
    }
    // Camera minutes from the ledger of what became sessions (api/_camera-recording.js): a calendar set is cut
    // from its recording and a set kept in 4K replaces its own, so counting the recordings still there missed them.
    // The larger of the two, so a month from before the ledger keeps what it counted
    if (!only) {
      const months = [];
      for (let d = new Date(start); d.getTime() < end; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.push(d.toISOString().slice(0, 7));
      const rc = redisClient();
      try {
        await rc.connect();
        let video = 0, audio = 0;
        for (const m of months) {
          video += Number(await rc.hGet(`cam_minutes:${m}`, `${slug}|video`)) || 0;
          audio += Number(await rc.hGet(`cam_minutes:${m}`, `${slug}|audio`)) || 0;
        }
        usage.liveVideoMinutes = Math.max(usage.liveVideoMinutes, Math.round(video * 100) / 100);
        usage.liveMinutes = Math.max(usage.liveMinutes, Math.round((video + audio) * 100) / 100);
      } catch (e) { console.error('[billing] camera minutes', slug, e.message); }
      finally { await rc.quit().catch(() => {}); }
    }
    // Streaming: Mux delivery usage for the period (up to the last full hour)
    // Mux reports streaming up to 12 hours ago
    const to = Math.min(end, Math.floor((Date.now() - 12.5 * 3600e3) / 3600e3) * 3600e3);
    if (to > start) {
      try {
        for (let page = 1; page <= 30; page++) {
          const b = await muxGet(auth, `/video/v1/delivery-usage?limit=100&page=${page}&timeframe[]=${Math.floor(start / 1000)}&timeframe[]=${Math.floor(to / 1000)}`);
          for (const r of b.data || []) if (!only || ids.has(r.asset_id)) {
            usage.deliveredMinutes += (Number(r.delivered_seconds) || 0) / 60;
            // The part watched in 4K (Mux reports it by resolution), priced at the 4K rate
            usage.delivered4KMinutes += (Number(r.delivered_seconds_by_resolution?.tier_2160p) || 0) / 60;
          }
          if ((b.data || []).length < 100) break;
        }
      } catch (e) { usage.notes.push('Streaming figures unavailable: ' + e.message); }
    }
  }
  // Files: Brand Kit, thumbnails and watermark images
  const prefixes = label ? [`brand/${slug}/label-${slugify(label)}/`] : only ? [`brand/${slug}/artist-${slugify(only)}/`] : [`brand/${slug}/`, `thumbnails/${slug}/`, `watermarks/${slug}/`];
  for (const prefix of prefixes) {
    let cursor;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      for (const b of page.blobs) usage.fileBytes += b.size || 0;
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
  return usage;
}

const round2 = n => Math.round(n * 100) / 100;

// Invoice lines: each service's usage, its cost and the price with the margin
// Each service's usage; with a plan, only what is above the plan's included amount is charged
// Streaming: minutes in HD and in 4K, each at its own rate. A plan's included minutes cover both together;
// what's above them is split between the two in proportion.
function deliveryLines(usage, inc, rates) {
  const total = usage.deliveredMinutes || 0, k4 = Math.min(total, usage.delivered4KMinutes || 0), hd = total - k4;
  const share = total > 0 ? Math.min(1, (inc.deliveredMinutes || 0) / total) : 0;
  const lines = [{ key: 'videoDelivery', label: 'Streaming and downloads', quantity: hd, included: hd * share, unit: 'minutes delivered', rate: rates.videoDelivery }];
  if (k4 > 0) lines.push({ key: 'videoDelivery4K', label: 'Streaming and downloads in 4K', quantity: k4, included: k4 * share, unit: 'minutes delivered in 4K', rate: Number(rates.videoDelivery4K ?? DEFAULT_RATES.videoDelivery4K) || 0 });
  return lines;
}
// A discount on an account's usage prices (Accounts, admin): percent, 0–100. Redis hash billing_discounts.
export const DISCOUNTS_KEY = 'billing_discounts';
export async function readDiscount(redis, slug) {
  const v = Number(await redis.hGet(DISCOUNTS_KEY, slug).catch(() => 0));
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0;
}
function liveIncluded(usage, plan) {
  const live = usage.liveMinutes || 0;
  if (!(plan && Number(plan.price) > 0)) return 0;
  const cap = plan.included?.recordedMinutes;
  return cap == null ? live : Math.max(0, live - Math.max(0, (usage.liveVideoMinutes ?? live) - cap));
}
// How many cameras an account may add (0 = no limit): the Artist plan records from one (api/cameras.js)
export async function cameraSlotsFor(redis, slug) {
  const plan = await readPlan(redis, slug).catch(() => null);
  if (!plan) return 0;
  return planForType(plan, await accountTypeOf(redis, slug)).cameraSlots || 0;
}
export function priceUsage(usage, rates, plan, discount = 0) {
  // Usage is priced at cost plus the margin, less the account's discount (the plan's own price is unchanged)
  const off = 1 - Math.min(100, Math.max(0, Number(discount) || 0)) / 100;
  const m = (1 + (Number(rates.margin) || 0)) * off;
  const gb = usage.fileBytes / 1e9;
  const inc = plan?.included || {};
  const lines = [
    { key: 'videoStorage', label: 'Video storage', quantity: usage.storedMinutes, included: inc.storedMinutes || 0, unit: 'minutes stored', rate: rates.videoStorage },
    ...deliveryLines(usage, inc, rates),
    { key: 'videoEncoding', label: 'New video processing', quantity: usage.newMinutes, included: 0, unit: 'minutes added', rate: rates.videoEncoding },
    // Recording from cameras: in every monthly plan (the Artist plan up to its recorded hours; decks audio never
    // counts); pay as you go (Trial Month, no plan) pays it per minute
    { key: 'liveRecording', label: 'Recording from cameras', quantity: usage.liveMinutes || 0, included: liveIncluded(usage, plan), unit: 'minutes recorded', rate: Number(rates.liveRecording ?? DEFAULT_RATES.liveRecording) || 0 },
    { key: 'fileStorage', label: 'File storage', quantity: gb, included: inc.fileGB || 0, unit: 'GB', rate: rates.fileStorage },
  ].map(l => {
    const billable = Math.max(0, l.quantity - l.included);
    return { ...l, quantity: round2(l.quantity), billable: round2(billable), cost: round2(billable * l.rate), amount: round2(billable * l.rate * m) };
  });
  const usageTotal = round2(lines.reduce((s, l) => s + l.amount, 0));
  const planAmount = plan && Number(plan.price) > 0 ? round2(Number(plan.price)) : 0;
  return { lines, usageTotal, plan: plan || null, planAmount, total: round2(usageTotal + planAmount), currency: rates.currency || 'gbp', discount: Math.round((1 - off) * 100) };
}

export function stripeClient() {
  const sk = (process.env.LA_STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY);   // local / assets own Stripe account first, else the Vercel integration
  return sk ? new Stripe(sk) : null;
}
// Whether the Stripe key in use takes real payments (sk_live_ / rk_live_), not the sandbox
export const stripeLive = () => /^(sk|rk)_live_/.test(String(process.env.LA_STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY || '').trim());

// Accounts marked as tests by local / assets (Billing → All accounts): left out of the weekly numbers
export const TEST_ACCOUNTS_KEY = 'test_accounts';
export async function readTestAccounts(redis) {
  return new Set(await redis.sMembers(TEST_ACCOUNTS_KEY).catch(() => []) || []);
}

// The venue's Stripe customer, made on first use
const EU = new Set('AT BE BG CY CZ DE DK EE ES FI FR GR HR HU IE IT LT LU LV MT NL PL PT RO SE SI SK'.split(' '));
// The billing details printed on the Stripe invoice: legal name, postal address and VAT number
export async function applyDetails(stripe, id, details) {
  if (!details?.legalName) return;
  await stripe.customers.update(id, {
    name: details.legalName,
    address: { line1: details.line1 || undefined, line2: details.line2 || undefined, city: details.city || undefined, postal_code: details.postcode || undefined, country: details.country || 'GB' },
  });
  if (details.vat) {
    const type = details.country === 'GB' ? 'gb_vat' : EU.has(details.country) ? 'eu_vat' : null;
    if (!type) return;
    const have = await stripe.customers.listTaxIds(id, { limit: 20 }).catch(() => ({ data: [] }));
    if (have.data.some(t => t.value.replace(/\s+/g, '').toUpperCase() === details.vat)) return;
    for (const t of have.data) await stripe.customers.deleteTaxId(id, t.id).catch(() => {});
    await stripe.customers.createTaxId(id, { type, value: details.vat }).catch(e => console.error('[billing] VAT number', id, e.message));
  }
}
export async function venueCustomer(stripe, redis, slug, { email, name, details }) {
  const saved = await redis.get(`billing_customer:${slug}`);
  if (saved) {
    // A customer saved from another Stripe account (after switching accounts) is made again here
    const ok = await stripe.customers.retrieve(saved).then(c => !c.deleted).catch(() => false);
    if (ok) {
      if (email) await stripe.customers.update(saved, { email, name: name || undefined }).catch(() => {});
      await applyDetails(stripe, saved, details);
      return saved;
    }
  }
  const c = await stripe.customers.create({ email: email || undefined, name: name || slug, metadata: { venueSlug: slug } });
  await redis.set(`billing_customer:${slug}`, c.id);
  await applyDetails(stripe, c.id, details);
  return c.id;
}

// The card the customer saved at sign-up (or later through Stripe), if any
export async function defaultCard(stripe, customer) {
  const c = await stripe.customers.retrieve(customer).catch(() => null);
  const pm = c && !c.deleted ? c.invoice_settings?.default_payment_method : null;
  return pm ? (typeof pm === 'string' ? pm : pm.id) : null;
}

export function venueEntries() {
  return Object.entries(getVenuesConfig()).map(([slug, cfg]) => ({ slug, cfg, auth: getMuxAuthForVenue({ slug, ...cfg }) }));
}

export async function accountTypeOf(redis, slug) {
  const cfg = getVenuesConfig()[slug];
  return (await redis.get(`brand_org_type:${slug}`)) || (await redis.get(`account_type:${slug}`)) || cfg?.type || (/team$/i.test(String(cfg?.name || '')) ? 'management' : 'venue');
}

export async function sendInvoiceEmail(to, data) {
  if (!(process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim()) throw new Error("Email is not set up (LA_RESEND_API_KEY)");
  const m = invoiceEmail(data);
  const r = await sendFromInbox(new Resend((process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim()), { to, subject: m.subject, html: m.html, text: m.text });
  if (r?.error) throw new Error(mailError(r.error));
  console.log('[billing] invoice email accepted', to, r?.data?.id || '');
  return r;
}
// Who an account's invoice goes to: the address in Bill to, else its first sign-in email
export function billingEmailFor(slug, assignment) {
  const cfg = getVenuesConfig()[slug] || {};
  const list = Array.isArray(cfg.emails) ? cfg.emails : typeof cfg.emails === 'string' ? cfg.emails.split(/[\s,;]+/) : [];
  return (assignment?.email || list.map(e => String(e).trim()).find(e => /@/.test(e)) || '').toLowerCase();
}

// Creates and sends the invoice for one venue and one month (once). Two runs at the same time (the monthly job run
// again to pick up who's left, or the admin's Send invoice while it runs) never invoice the same account twice:
// the second finds it locked and leaves it.
export async function invoiceVenue(redis, stripe, who, period) {
  const lock = `billing_lock:${who.slug}:${who.target || 'venue'}:${period.key}`;
  let out = { skipped: true, reason: 'Being invoiced already' };
  await withLock(redis, lock, 300, async () => { out = await invoiceVenueOnce(redis, stripe, who, period); });
  return out;
}
async function invoiceVenueOnce(redis, stripe, { slug, auth, email, name, target = 'venue', planId }, period) {
  const doneKey = `billing_invoiced:${slug}:${target}:${period.key}`;
  const existing = await redis.get(doneKey);
  if (existing) return { skipped: true, invoice: existing };
  const rates = await readRates(redis, slug);
  const plans = await readPlans(redis);
  const artist = target.startsWith('artist:') ? target.slice(7) : null;
  const label = target.startsWith('label:') ? target.slice(6) : null;
  // At the price and allowances of what is billed: an artist, a record label, or the account's own type
  const type = artist ? 'artist' : label ? 'label' : await accountTypeOf(redis, slug);
  const plan = planForType(planId !== undefined ? (plans.find(p => p.id === planId) || null) : await readPlan(redis, slug, target), type);
  const usage = await venueUsage(slug, auth, period, artist, label);
  const priced = priceUsage(usage, rates, plan, await readDiscount(redis, slug));
  if (priced.total < 0.3) { await redis.set(doneKey, 'none'); return { skipped: true, reason: 'Nothing to bill' }; }
  // Billed every month even before the legal name and address are filled in Bill to: the account's name stands in
  // (and Stripe keeps any address the client gave at checkout)
  const saved = (await readAssignments(redis, slug))[target]?.details || null;
  const details = saved?.legalName ? saved : { ...(saved || {}), legalName: name };
  const customer = await venueCustomer(stripe, redis, target === 'venue' ? slug : `${slug}:${target}`, { email, name, details });
  const currency = priced.currency;
  // Accounts from a sign-up pay the plan through their Stripe subscription: invoice the usage above it only
  // Only a subscription that exists in this Stripe account counts: one saved in the sandbox (before the switch to
  // live) would otherwise leave the plan unbilled. Any other error stops this bill rather than charge the plan twice.
  const as = (await readAssignments(redis, slug))[target] || {};
  const viaSubscription = !as.subscription ? false : !as.subscriptionId ? true : await stripe.subscriptions.retrieve(as.subscriptionId)
    .then(s => !['canceled', 'incomplete_expired'].includes(s.status))
    .catch(e => { if (e.code === 'resource_missing') return false; throw e; });
  if (viaSubscription) priced.total = priced.usageTotal;
  if (priced.total < 0.3) { await redis.set(doneKey, 'none'); return { skipped: true, reason: 'Nothing above the plan to bill' }; }
  if (priced.planAmount && !viaSubscription) {
    await stripe.invoiceItems.create({ customer, currency, amount: Math.round(priced.planAmount * 100), description: `${plan.name || 'Plan'} · ${period.label}` });
  }
  for (const l of priced.lines) {
    if (l.amount < 0.01) continue;
    const over = l.included ? ` (${l.billable.toLocaleString('en-GB')} over the ${l.included.toLocaleString('en-GB')} included)` : '';
    await stripe.invoiceItems.create({ customer, currency, amount: Math.round(l.amount * 100), description: `${l.label} · ${l.quantity.toLocaleString('en-GB')} ${l.unit}${over}${priced.discount ? ` · ${priced.discount}% discount` : ''} · ${period.label}` });
  }
  // A card saved at sign-up is charged on the 1st; otherwise the invoice is emailed with 14 days to pay
  const card = await defaultCard(stripe, customer);
  const invoice = await stripe.invoices.create({
    customer, pending_invoice_items_behavior: 'include',
    ...(card ? { collection_method: 'charge_automatically', default_payment_method: card, auto_advance: true } : { collection_method: 'send_invoice', days_until_due: 14 }),
    description: `local / assets™ · ${plan ? plan.name + ' · ' : ''}${period.label}`, metadata: { venueSlug: slug, target, period: period.key },
  });
  let sent = await stripe.invoices.finalizeInvoice(invoice.id);
  if (card) {
    // A declined card leaves the invoice open: Stripe retries it and emails the customer a link to pay
    sent = await stripe.invoices.pay(sent.id).catch(e => { console.error('[billing] card charge failed', slug, sent.id, e.message); return sent; });
  } else {
    await stripe.invoices.sendInvoice(sent.id).catch(() => {});
  }
  await redis.set(doneKey, sent.id);
  // Our own email too, with the month line by line and the link (Stripe only emails invoices sent to pay)
  if (email) await sendInvoiceEmail(email, { name, period: period.label, plan: priced.planAmount && !viaSubscription ? { name: plan.name, amount: priced.planAmount } : null, lines: priced.lines, total: priced.total, url: sent.hosted_invoice_url, charged: card ? sent.status === 'paid' : false })
    .catch(e => console.error('[billing] invoice email', slug, e.message));
  return { invoice: sent.id, total: priced.total, url: sent.hosted_invoice_url || null, livemode: !!sent.livemode, charged: card ? sent.status === 'paid' : undefined };
}
