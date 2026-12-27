// How long sets are kept (Billing → Keep sets), so an account's storage stops growing and a plan can be one
// fixed price: a session's separate camera angles go ANGLE days after its edit is made, everything else of a
// set (its long form or edit, vertical clips, HQ audio) SET months after the set. Run daily (api/orphans.js).
//
// It never deletes anything it can't tell is a session's own part, and nothing without saying so first:
//   - only videos tagged with a session's artist and date (anything else, or tagged only with a name, is left);
//   - a camera angle only when its session has an edit that's ready (one camera's set IS the set: kept SET months);
//   - each clock starts at the later of the set's day and the day the video came in (an old set uploaded today
//     isn't gone next month);
//   - the account is emailed 7 days before, and a video goes only once that email went out 7 days ago (the daily
//     run, so an hour's slack);
//   - just before deleting, the video is read again and left alone if its artist, date or camera changed;
//   - never: an environment shared by several accounts (whose video would it be?), local / assets' own account,
//     accounts kept forever (retention_keep), a session waiting for its 4K (api/_keep4k.js).
// Modes: 'off' (the default: nothing), 'report' (works out what would go and when, deletes and emails nothing),
// 'on'. The report is kept 8 days for Billing → Keep sets.
import { getVenuesConfig, getMuxAuthForVenue, accountLogins, isAdminVenue } from './_venues.js';
import { listAllAssets } from './_verticals.js';
import { eachClient } from './_each-client.js';
import { waiting as waiting4k } from './_keep4k.js';
import { keepEndingEmail, mailFrom } from './_emails.js';
import { Resend } from 'resend';

export const RETENTION_KEY = 'retention';
export const KEEP_KEY = 'retention_keep';
export const REPORT_KEY = 'retention_report';
const noticeKey = slug => `retention_notice:${slug}`;
export const RETENTION_DEFAULTS = { mode: 'off', angleDays: 30, setMonths: 12 };
const DAY = 86400e3, WARN_MS = 7 * DAY;
const PARTS = ['EDIT', 'AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB'];
const MAX_DELETES = 300;   // per account per day: a large first clear-out is spread over days

const whole = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
export function cleanRetention(s) {
  s = s && typeof s === 'object' ? s : {};
  return { mode: ['off', 'report', 'on'].includes(s.mode) ? s.mode : 'off', angleDays: whole(s.angleDays, 7, 3650, 30), setMonths: whole(s.setMonths, 1, 120, 12) };
}
export async function readRetention(redis) {
  let s = null; try { s = JSON.parse(await redis.get(RETENTION_KEY) || 'null'); } catch {}
  return cleanRetention(s);
}

const tags = a => { try { const o = JSON.parse(String(a.passthrough || '')); return o && typeof o === 'object' ? o : null; } catch { return null; } };
const sessionKey = o => String(o.artist).toUpperCase().trim() + '|' + o.date;
const addMonths = (ms, n) => { const d = new Date(ms); d.setUTCMonth(d.getUTCMonth() + n); return d.getTime(); };

// Every part of a session in this account's videos, and when it's due to go
export function keepPlan(assets, s) {
  const edited = new Set();
  for (const a of assets) { const o = tags(a); if (a.status === 'ready' && o?.artist && o?.date && String(o.camera || '').toUpperCase() === 'EDIT') edited.add(sessionKey(o)); }
  const out = [];
  for (const a of assets) {
    if (a.status !== 'ready') continue;
    const o = tags(a);
    if (!o?.artist || !/^\d{4}-\d{2}-\d{2}$/.test(String(o.date || ''))) continue;
    if (/\s(FULL|UNSAVED) RECORDING$/i.test(String(o.artist))) continue;   // a camera's uncut recording: handled where it's made
    const day = Date.parse(o.date + 'T00:00:00Z');
    if (!day) continue;
    const camera = String(o.camera || 'MASTER').toUpperCase();
    const angle = !PARTS.includes(camera) && edited.has(sessionKey(o));
    const from = Math.max(day, (Number(a.created_at) || 0) * 1000);
    out.push({ id: a.id, artist: String(o.artist).toUpperCase().trim(), date: o.date, camera, angle,
      minutes: Math.round((Number(a.duration) || 0) / 60 * 10) / 10, due: angle ? from + s.angleDays * DAY : addMonths(from, s.setMonths) });
  }
  return out.sort((x, y) => x.due - y.due);
}

const mux = (auth, path, init = {}) => fetch('https://api.mux.com' + path, { ...init, headers: { Authorization: auth, ...(init.headers || {}) }, signal: AbortSignal.timeout(15000) });

// report: true works it out without deleting or emailing, whatever the mode (Billing → Keep sets → Make the report now)
export async function sweepRetention(redis, { report: reportOnly = false } = {}) {
  const s = await readRetention(redis);
  if (s.mode === 'off' && !reportOnly) return { mode: 'off' };
  const act = s.mode === 'on' && !reportOnly;
  const cfg = getVenuesConfig(), keep = new Set(await redis.sMembers(KEEP_KEY).catch(() => []));
  const byAuth = new Map();
  for (const slug of Object.keys(cfg)) {
    const auth = getMuxAuthForVenue({ slug, ...cfg[slug] });
    if (auth) byAuth.set(auth, [...(byAuth.get(auth) || []), slug]);
  }
  const now = Date.now(), accounts = [];
  const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
  const resend = key ? new Resend(key) : null;
  const run = await eachClient([...byAuth.entries()], async ([auth, slugs]) => {
    if (slugs.length > 1) { accounts.push({ slugs, name: slugs.map(x => cfg[x]?.name || x).join(', '), skipped: 'Shares its video storage with another account: never touched' }); return; }
    const slug = slugs[0], name = cfg[slug]?.name || slug;
    if (isAdminVenue({ slug, ...cfg[slug] })) return;
    const kept = keep.has(slug);
    let items = keepPlan(await listAllAssets(auth), s);
    const held = []; for (const x of items) if (await waiting4k(redis, x.id)) held.push(x.id);
    items = items.filter(x => !held.includes(x.id));
    const soon = items.filter(x => x.due - now <= WARN_MS);
    const row = { slug, name, kept, videos: items.length, minutes: Math.round(items.reduce((n, x) => n + x.minutes, 0)),
      soon: soon.length, soonMinutes: Math.round(soon.reduce((n, x) => n + x.minutes, 0)),
      next: soon.slice(0, 20).map(x => ({ artist: x.artist, date: x.date, camera: x.camera, angle: x.angle, due: x.due })), deleted: 0, emailed: 0 };
    accounts.push(row);
    if (!act || kept || !soon.length) return;
    const told = await redis.hGetAll(noticeKey(slug)).catch(() => ({})) || {};
    // The email first: every part that will go in the next 7 days and hasn't been told about yet
    const fresh = soon.filter(x => !told[x.id]);
    if (fresh.length) {
      const emails = accountLogins(slug, cfg[slug]).filter(l => !l.added).map(l => l.email);
      if (resend && emails.length) {
        const by = new Map();
        for (const x of fresh) { const k = x.artist + '|' + x.date + '|' + (x.angle ? 'angles' : 'set'); const v = by.get(k); if (!v || x.due > v.until) by.set(k, { artist: x.artist, date: x.date, what: x.angle ? 'angles' : 'set', until: Math.max(x.due, now + WARN_MS) }); }
        const m = keepEndingEmail({ name, sessions: [...by.values()].sort((a, b) => a.until - b.until), angleDays: s.angleDays, setMonths: s.setMonths });
        const sent = await resend.emails.send({ from: mailFrom(), replyTo: 'info@local-assets.com', to: emails, subject: m.subject, html: m.html, text: m.text }).catch(e => ({ error: e }));
        if (sent?.error) { console.error('[retention] email', slug, sent.error.message || sent.error); return; }   // nothing goes without the email
        row.emailed = by.size;
      } else { console.log('[retention]', slug, 'no email to tell: nothing deleted'); return; }
      for (const x of fresh) { await redis.hSet(noticeKey(slug), x.id, String(now)); told[x.id] = String(now); }
    }
    // Then what's due and was told about 7 days ago, one by one, each read again first
    for (const x of soon) {
      if (row.deleted >= MAX_DELETES) break;
      if (x.due > now || !(now - Number(told[x.id] || now) >= WARN_MS - 3600e3)) continue;
      const r = await mux(auth, `/video/v1/assets/${encodeURIComponent(x.id)}`).catch(() => null);
      if (r && r.status === 404) { await redis.hDel(noticeKey(slug), x.id); continue; }
      const a = r && r.ok ? (await r.json().catch(() => ({}))).data : null;
      const o = a && tags(a);
      if (!o || String(o.artist || '').toUpperCase().trim() !== x.artist || o.date !== x.date || String(o.camera || 'MASTER').toUpperCase() !== x.camera) continue;
      const d = await mux(auth, `/video/v1/assets/${encodeURIComponent(x.id)}`, { method: 'DELETE' }).catch(() => null);
      if (d && (d.ok || d.status === 404)) { row.deleted++; await redis.hDel(noticeKey(slug), x.id); }
    }
    if (row.deleted) console.log(`[retention] ${slug}: ${row.deleted} past their time deleted`);
  }, { limit: 4, deadlineMs: 240e3 });
  const out = { at: now, mode: s.mode, acted: act, angleDays: s.angleDays, setMonths: s.setMonths, accounts: accounts.sort((a, b) => (b.soon || 0) - (a.soon || 0)), late: run.late.length, failed: run.failed.length };
  await redis.set(REPORT_KEY, JSON.stringify(out), { EX: 8 * 86400 }).catch(() => {});
  return out;
}
