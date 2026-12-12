import './_report.js';   // errors go to Rollbar
import crypto from 'crypto';
import { redisClient as sharedRedis } from './_redis.js';
import { verifyWebToken, getWebSessionAuth, freshVenues } from './_venues.js';
import { relayKeyHash, tokenKey } from './camera-relay.js';
import { djlinkOn, playsKey, djStatusKey, KEEP_MS, cleanPlay } from './_djlink.js';

// Pro DJ Link tracklists (api/_djlink.js).
//   POST { plays: [...] }        the venue relay (relay key or a™'s sign-in, like api/camera-relay.js) sends the tracks played
//   GET  ?on=1                   whether the signed-in account has Pro DJ Link
//   GET  ?from=<ms>&to=<ms>      the tracks played in that time (a recorded set), oldest first

export const config = { maxDuration: 15 };

const redisClient = async () => {
  const r = sharedRedis();
  await r.connect();
  return r;
};

// The relay's account, from its key or a™'s sign-in token (the account itself, never an artist with access to it)
async function relaySlug(req, redis) {
  const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (raw.startsWith('eyJ') && verifyWebToken(raw)) {
    await freshVenues();
    const s = getWebSessionAuth(req);
    return s?.venueSlug && !s.member ? s.venueSlug : '';
  }
  const dot = raw.indexOf('.');
  const slug = dot > 0 ? raw.slice(0, dot) : '', secret = dot > 0 ? raw.slice(dot + 1) : '';
  if (!/^[A-Za-z0-9-]{1,60}$/.test(slug) || secret.length < 20) return '';
  const want = await redis.get(tokenKey(slug)), got = relayKeyHash(secret);
  return want && want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got)) ? slug : '';
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'POST') {
    // No key or sign-in at all: refused before opening the database
    if (!String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()) return res.status(401).json({ error: 'Relay key not valid' });
    let redis;
    try { redis = await redisClient(); } catch (e) { console.error('[djlink] redis', e.message); return res.status(503).json({ error: 'Try again in a moment' }); }
    try {
      const slug = await relaySlug(req, redis);
      if (!slug) return res.status(401).json({ error: 'Relay key not valid' });
      if (!djlinkOn(slug)) return res.status(403).json({ error: 'Live Tracklist is not on for this account', djlink: false });
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const now = Date.now();
      const plays = (Array.isArray(body.plays) ? body.plays : []).slice(0, 100).map(p => cleanPlay(p, now)).filter(Boolean);
      // The same play sent twice (a retry) is the same member, so it's kept once
      if (plays.length) await redis.zAdd(playsKey(slug), plays.map(p => ({ score: p.at, value: JSON.stringify(p) })));
      await redis.zRemRangeByScore(playsKey(slug), 0, now - KEEP_MS);
      if (plays.length) console.log('[djlink]', slug, plays.length, 'tracks', plays.map(p => `${p.deck}: ${p.artist} - ${p.title}`).join(' | ').slice(0, 300));
      return res.status(200).json({ ok: true, kept: plays.length });
    } catch (e) {
      console.error('[djlink] post', e.message);
      return res.status(500).json({ error: 'Could not keep the tracks' });
    } finally { await redis.quit().catch(() => {}); }
  }

  if (req.method !== 'GET') return res.status(405).end();
  await freshVenues();
  const session = getWebSessionAuth(req);
  if (!session?.venueSlug) return res.status(401).json({ error: 'Sign in' });
  const slug = session.venueSlug;
  // The account itself sees its tracklists (artists with access see their sets, not the venue's whole night)
  const on = djlinkOn(slug) && !session.member;
  if (req.query.on || !on) return res.status(200).json({ on, plays: [] });

  const from = Math.round(Number(req.query.from)), to = Math.round(Number(req.query.to));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 16 * 3600e3) return res.status(400).json({ error: 'from and to (ms), at most 16 hours apart' });
  const redis = await redisClient();
  try {
    const [rows, seen] = await Promise.all([redis.zRangeByScore(playsKey(slug), from, to), redis.get(djStatusKey(slug))]);
    const plays = rows.map(x => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
    return res.status(200).json({ on, plays, relay: seen ? JSON.parse(seen) : null });
  } catch (e) {
    console.error('[djlink] get', slug, e.message);
    return res.status(500).json({ error: 'Could not read the tracklist' });
  } finally { await redis.quit().catch(() => {}); }
}
