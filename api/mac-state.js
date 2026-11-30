import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { getWebSessionAuth } from './_venues.js';

// THIS MAC from anywhere: the a™ app on a venue Mac reports the cameras and mixer plugged into it and which
// Camera Control slot each is linked to; Camera Control on the web shows that and can change a link. A change
// waits here until that Mac picks it up (with its next report, every few seconds while someone is looking).
//   POST { report: {...} }   from the app: saves its state, answers with the changes waiting for it
//   GET                      from the web: the account's Macs
//   POST { action: 'link' | 'unlink', mac, slotId, video, audio }   from the web: a change for one Mac
const macsKey = slug => `macs:${slug}`;
const cmdKey = (slug, mac) => `mac_cmds:${slug}:${mac}`;
const watchKey = slug => `mac_watch:${slug}`;
const ONLINE_MS = 90e3;       // a Mac that hasn't reported for this long is shown offline
const FORGET_MS = 30 * 86400e3;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const validMac = v => /^[a-f0-9]{16,40}$/.test(String(v || ''));
const names = list => (Array.isArray(list) ? list : []).slice(0, 40).map(n => clean(n, 120)).filter(Boolean);

async function withRedis(fn) {
  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  await redis.connect();
  try { return await fn(redis); } finally { await redis.quit().catch(() => {}); }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  const slug = session.venueSlug;
  // The account's own people only: an artist with access to a venue sees no cameras
  if (!slug || session.member) return res.status(200).json({ macs: [] });
  const body = req.body || {};

  // ── From the app ──
  if (req.method === 'POST' && body.report) {
    const r = body.report;
    if (!validMac(r.mac)) return res.status(400).json({ error: 'Bad report' });
    const links = {};
    for (const [id, l] of Object.entries(r.links || {}).slice(0, 32)) {
      if (!l || typeof l !== 'object') continue;
      links[clean(id, 80)] = { kind: l.kind === 'audio' ? 'audio' : 'camera', video: clean(l.video, 120), audio: clean(l.audio, 120), sound: clean(l.sound, 120),
        state: clean(l.state, 20), detail: clean(l.detail, 160) };
    }
    const entry = { name: clean(r.name, 60) || 'Mac', version: clean(r.version, 20), at: Date.now(),
      devices: { video: names(r.devices?.video), audio: names(r.devices?.audio) }, links };
    return await withRedis(async redis => {
      await redis.hSet(macsKey(slug), r.mac, JSON.stringify(entry));
      const [cmds, watching] = await Promise.all([redis.lRange(cmdKey(slug, r.mac), 0, -1), redis.exists(watchKey(slug))]);
      if (cmds.length) await redis.del(cmdKey(slug, r.mac));
      return res.status(200).json({
        cmds: cmds.map(c => { try { return JSON.parse(c); } catch { return null; } }).filter(Boolean),
        // Someone has Camera Control open: report every few seconds, so changes show quickly
        fast: !!watching,
      });
    });
  }

  // ── From the web ──
  if (req.method === 'GET') {
    return await withRedis(async redis => {
      await redis.set(watchKey(slug), '1', { EX: 60 });
      const all = await redis.hGetAll(macsKey(slug));
      const now = Date.now(), macs = [], old = [];
      for (const [id, raw] of Object.entries(all)) {
        let m; try { m = JSON.parse(raw); } catch { old.push(id); continue; }
        if (now - m.at > FORGET_MS) { old.push(id); continue; }
        macs.push({ id, ...m, online: now - m.at < ONLINE_MS });
      }
      if (old.length) await redis.hDel(macsKey(slug), old);
      macs.sort((a, b) => b.at - a.at);
      return res.status(200).json({ macs });
    });
  }

  if (req.method !== 'POST') return res.status(405).end();
  if (body.action !== 'link' && body.action !== 'unlink') return res.status(400).json({ error: 'Unknown action' });
  if (!validMac(body.mac)) return res.status(400).json({ error: 'Unknown Mac' });
  const slotId = clean(body.slotId, 80);
  return await withRedis(async redis => {
    const raw = await redis.hGet(macsKey(slug), body.mac);
    if (!raw) return res.status(404).json({ error: 'That Mac isn\'t connected to this account' });
    const cams = JSON.parse(await redis.get(`cameras:${slug}`) || '[]');
    const cam = cams.find(c => c.id === slotId);
    if (!cam) return res.status(404).json({ error: 'Camera not found' });
    const kind = cam.kind === 'audio' ? 'audio' : 'camera';
    const cmd = body.action === 'unlink'
      ? { type: 'unlink', venue: slug, slotId }
      : { type: 'link', venue: slug, slotId, slotName: clean(cam.name, 60), kind, video: kind === 'audio' ? '' : clean(body.video, 120), audio: clean(body.audio, 120) };
    if (cmd.type === 'link' && (kind === 'audio' ? !cmd.audio : !cmd.video)) return res.status(400).json({ error: 'Choose a device' });
    // Only the newest change per slot matters
    const queued = (await redis.lRange(cmdKey(slug, body.mac), 0, -1)).filter(c => { try { return JSON.parse(c).slotId !== slotId; } catch { return false; } });
    await redis.del(cmdKey(slug, body.mac));
    await redis.rPush(cmdKey(slug, body.mac), [...queued, JSON.stringify({ ...cmd, at: Date.now() })]);
    await redis.expire(cmdKey(slug, body.mac), 600);
    await redis.set(watchKey(slug), '1', { EX: 60 });
    return res.status(200).json({ ok: true, pending: cmd });
  });
}
