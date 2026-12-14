import './_report.js';   // errors go to Rollbar
import { bdel as del, canon } from './_brandstore.js';
import { getWebSessionAuth } from './_venues.js';
import { thumbnailPrefix } from './_thumbnails.js';
import { redisClient } from './_redis.js';
import { assetsChanged, thumbsChangedNow } from './_asset-cache.js';

// Permanently deletes one file from Distribution History.
//  - Mux assets: checked with the venue's own Mux token (another venue's asset returns 404),
//    then deleted in Mux.
//  - Uploaded thumbnails ("blob:<pathname>"): must live in this venue's thumbnails folder.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();

  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  if (session.member) return res.status(403).json({ error: 'Only the account can do this' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  const id = String(body.id || '');

  try {
    if (id.startsWith('blob:')) {
      const pathname = id.slice(5);
      if (!session.venueSlug || !pathname.startsWith(thumbnailPrefix(session.venueSlug)) || pathname.includes('..')) {
        return res.status(403).json({ error: 'Not your file' });
      }
      let url = String(body.url || '');
      let ok = false;
      try { const u = new URL(url); ok = /\.public\.blob\.vercel-storage\.com$/.test(u.hostname) && decodeURIComponent(u.pathname.slice(1)) === pathname; } catch {}
      // No link sent (Delete session lists some files by id only): the file's address from its path, which was
      // checked above to be in this account's own thumbnails folder
      if (!ok) url = canon(pathname);
      await del(url);
      await thumbsChangedNow(session.venueSlug);
      return res.status(200).json({ ok: true });
    }

    if (!/^[A-Za-z0-9]{10,64}$/.test(id)) { console.warn('[delete-asset] not a file id:', id.slice(0, 40)); return res.status(400).json({ error: 'Invalid asset' }); }
    if (!session.muxAuth) return res.status(403).json({ error: 'No video account for this venue' });

    const check = await fetch(`https://api.mux.com/video/v1/assets/${id}`, {
      headers: { Authorization: session.muxAuth }, signal: AbortSignal.timeout(10000),
    });
    if (check.status === 404) return res.status(404).json({ error: 'Not found in your account' });
    if (!check.ok) return res.status(502).json({ error: `Cloud Storage error (${check.status})` });

    const r = await fetch(`https://api.mux.com/video/v1/assets/${id}`, {
      method: 'DELETE', headers: { Authorization: session.muxAuth }, signal: AbortSignal.timeout(10000),
    });
    if (!r.ok && r.status !== 404) return res.status(502).json({ error: `Cloud Storage error (${r.status})` });
    console.log('[delete-asset]', session.email, session.venueSlug, id);
    // Every screen's copy of the video list is out of date now (api/_asset-cache.js)
    { const r2 = redisClient(); try { await r2.connect(); await assetsChanged(r2, session.muxAuth); } catch (e) { console.warn('[delete-asset] list version', e.message); } finally { await r2.quit().catch(() => {}); } }
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('[delete-asset]', e.message);
    return res.status(500).json({ error: e.message });
  }
}
