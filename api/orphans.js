import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { sweepOrphans } from './_orphans.js';
import { refreshRegistry } from './_venues.js';
import { sweepRetention } from './_retention.js';

// Daily, 03:30 UTC (vercel.json): invited artists and labels no one works with any more, whose 10 days have
// passed without a plan of their own, lose their Brand Kit and @username (api/_orphans.js); then sets past the
// time they're kept (Billing → Keep sets, api/_retention.js: off unless turned on there)
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.CRON_SECRET;
  const ok = secret ? req.headers.authorization === `Bearer ${secret}` : !process.env.VERCEL && /vercel-cron/i.test(req.headers['user-agent'] || '');   // on Vercel: CRON_SECRET only
  if (!ok) return res.status(401).json({ error: 'Cron only' });
  const redis = redisClient();
  try {
    await redis.connect();
    await refreshRegistry(redis);
    const deleted = await sweepOrphans(redis);
    console.log('[orphans] sweep', deleted, 'deleted');
    const kept = await sweepRetention(redis).catch(e => { console.error('[retention]', e.message); return { error: e.message }; });
    if (kept?.accounts) console.log('[retention]', kept.mode, kept.accounts.reduce((n, a) => n + (a.deleted || 0), 0), 'deleted,', kept.accounts.reduce((n, a) => n + (a.emailed || 0), 0), 'sets told about');
    return res.status(200).json({ deleted, retention: kept?.mode || 'off' });
  } catch (e) {
    console.error('[orphans] sweep', e.message);
    return res.status(500).json({ error: e.message });
  } finally { await redis.quit().catch(() => {}); }
}
