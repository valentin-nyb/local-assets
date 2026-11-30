import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { getWebSessionAuth } from './_venues.js';
import { listLiveStreams } from './_live.js';
import { verticalsHealth } from './_verticals.js';
import { djlinkOn, djStatusKey } from './_djlink.js';
import { inSession, isManaged } from './_cam-sessions.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();

  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });

  const verticals = async () => {
    const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
    await redis.connect();
    try { return await verticalsHealth(redis, session.venueSlug); } finally { await redis.quit().catch(() => {}); }
  };
  // Only this account's own cameras (and decks), by their names: its Mux storage can hold other live streams
  // (an old stream, or one shared with another account), which showed as "live" here although no camera of
  // this account was on
  let djPlayers = null;   // null: no Pro DJ Link on this account
  const ownCameras = async () => {
    const all = await listLiveStreams(session.muxAuth, { includeDisabled: true });   // closed ones count as off
    const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
    await redis.connect();
    let cams = [];
    const rec = {};   // streamId → in a session now (what's streamed outside one isn't recorded)
    try {
      cams = JSON.parse(await redis.get(`cameras:${session.venueSlug}`) || '[]');
      for (const c of cams) if (c.streamId) rec[c.streamId] = !(await isManaged(redis, c.streamId)) || await inSession(redis, c.streamId);
      // Pro DJ Link: the CDJs the venue relay saw on the DJ network (it reports every 30 s)
      if (djlinkOn(session.venueSlug)) {
        const dj = JSON.parse(await redis.get(djStatusKey(session.venueSlug)) || 'null');
        djPlayers = dj && Date.now() - dj.at < 90000 ? (dj.players || []).length : 0;
      }
    } catch { cams = cams || []; } finally { await redis.quit().catch(() => {}); }
    const byId = new Map(cams.filter(c => c.streamId).map(c => [c.streamId, c]));
    // In Camera Control's order (CAM 01 first): the dashboard banner shows the first one live
    const order = new Map(cams.map((c, i) => [c.streamId, i]));
    return all.filter(s => byId.has(s.id)).sort((a, b) => order.get(a.id) - order.get(b.id))
      .map(s => ({ ...s, name: byId.get(s.id).name || s.name, kind: byId.get(s.id).kind || '', main: !!byId.get(s.id).main, recording: rec[s.id] !== false }));
  };
  const [cameras, clips] = await Promise.all([
    session.muxAuth && session.venueSlug
      ? ownCameras().catch(e => { console.error('[system-health] live', e.message); return null; })
      : Promise.resolve([]),
    session.venueSlug ? verticals().catch(e => { console.error('[system-health] verticals', e.message); return null; }) : Promise.resolve(null),
  ]);

  return res.status(200).json({ cameras, clips, djPlayers, timestamp: Date.now() });
}
