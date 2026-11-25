import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { sweepOrphans } from './_orphans.js';
import { refreshRegistry } from './_venues.js';

// Daily, 03:30 UTC (vercel.json): invited artists and labels no one works with any more, whose 10 days have
// passed without a plan of their own, lose their Brand Kit and @username (api/_orphans.js)
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.CRON_SECRET;
  const ok = secret ? req.headers.authorization === `Bearer ${secret}` : /vercel-cron/i.test(req.headers['user-agent'] || '');
  if (!ok) return res.status(401).json({ error: 'Cron only' });
  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  try {
    await redis.connect();
    await refreshRegistry(redis);
    const deleted = await sweepOrphans(redis);
    console.log('[orphans] sweep', deleted, 'deleted');
    return res.status(200).json({ deleted });
  } catch (e) {
    console.error('[orphans] sweep', e.message);
    return res.status(500).json({ error: e.message });
  } finally { await redis.quit().catch(() => {}); }
}
