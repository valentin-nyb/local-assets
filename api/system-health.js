import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { getWebSessionAuth } from './_venues.js';
import { listLiveStreams } from './_live.js';
import { verticalsHealth } from './_verticals.js';
import { djlinkOn, djStatusKey } from './_djlink.js';
import { managedKey, openKey } from './_cam-sessions.js';

// Everything about the account's cameras besides the live list, in one read (the header asks every 5 s from every
// open page, and the database charges per command): each camera's session state, an iPad or phone filming it,
// and the Pro DJ Link status. rec: streamId → recorded now (not run in sessions, or in one now).
export async function camState(redis, slug, cams, dj) {
  const streams = cams.filter(c => c.streamId), n = streams.length;
  const keys = [...streams.map(c => managedKey(c.streamId)), ...streams.map(c => openKey(c.streamId)), ...cams.map(c => `deck_here:${slug}:${c.id}`), ...(dj ? [djStatusKey(slug)] : [])];
  const v = keys.length ? await redis.mGet(keys) : [];
  const rec = {}, here = {};
  let djPlayers = null;
  streams.forEach((c, i) => { rec[c.streamId] = v[i] == null || v[n + i] != null; });
  cams.forEach((c, i) => { try { const h = JSON.parse(v[2 * n + i] || 'null'); if (h && Date.now() - h.at < 30e3) here[c.id] = { device: h.device || '', state: h.state || '', at: h.at }; } catch {} });
  // Pro DJ Link: the CDJs the venue relay saw on the DJ network (it reports every 30 s)
  if (dj) { const d = JSON.parse(v[2 * n + cams.length] || 'null'); djPlayers = d && Date.now() - d.at < 90000 ? (d.players || []).length : 0; }
  return { rec, here, djPlayers };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();

  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });

  const verticals = async () => {
    const redis = redisClient();
    await redis.connect();
    try { return await verticalsHealth(redis, session.venueSlug); } finally { await redis.quit().catch(() => {}); }
  };
  // Only this account's own cameras (and decks), by their names: its Mux storage can hold other live streams
  // (an old stream, or one shared with another account), which showed as "live" here although no camera of
  // this account was on
  let djPlayers = null;   // null: no Pro DJ Link on this account
  const ownCameras = async () => {
    const redis = redisClient();
    await redis.connect();
    // closed ones count as off; the same list Camera Control's screens share
    // The live list (shared by the account's screens) and the cameras at the same time
    const [all, camsRaw] = await Promise.all([listLiveStreams(session.muxAuth, { includeDisabled: true, redis }), redis.get(`cameras:${session.venueSlug}`).catch(() => null)])
      .catch(async e => { await redis.quit().catch(() => {}); throw e; });
    let cams = [];
    const rec = {};   // streamId → in a session now (what's streamed outside one isn't recorded)
    const here = {};  // slot id → an iPad or phone filming or recording it now (Film here / Record here)
    try {
      cams = JSON.parse(camsRaw || '[]');
      const st = await camState(redis, session.venueSlug, cams, djlinkOn(session.venueSlug));
      Object.assign(rec, st.rec); Object.assign(here, st.here); if (st.djPlayers != null) djPlayers = st.djPlayers;
    } catch { cams = cams || []; } finally { await redis.quit().catch(() => {}); }
    const byId = new Map(cams.filter(c => c.streamId).map(c => [c.streamId, c]));
    // In Camera Control's order (CAM 01 first): the dashboard banner shows the first one live
    const order = new Map(cams.map((c, i) => [c.streamId, i]));
    return all.filter(s => byId.has(s.id)).sort((a, b) => order.get(a.id) - order.get(b.id))
      .map(s => { const c = byId.get(s.id); return { ...s, camId: c.id, name: c.name || s.name, kind: c.kind || '', main: !!c.main, recording: rec[s.id] !== false, here: here[c.id] || null }; });
  };
  // ?cams=1: the cameras only (the header's ON AIR box asks every few seconds; the clips check isn't needed)
  const camsOnly = req.query?.cams === '1';
  const [cameras, clips] = await Promise.all([
    session.muxAuth && session.venueSlug
      ? ownCameras().catch(e => { console.error('[system-health] live', e.message); return null; })
      : Promise.resolve([]),
    session.venueSlug && !camsOnly ? verticals().catch(e => { console.error('[system-health] verticals', e.message); return null; }) : Promise.resolve(null),
  ]);

  return res.status(200).json({ cameras, clips, djPlayers, timestamp: Date.now() });
}
