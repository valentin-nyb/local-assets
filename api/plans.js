import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { readPlans, planForType, SITE_PLANS, useKeepWindow } from './_billing.js';
import { readRetention } from './_retention.js';

// Public plan list for the home page (names, prices and what each includes), as edited in Billing → Plans.
// Nothing private: the same numbers the pricing section shows. Cached at the edge for a minute.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  const redis = redisClient();
  try {
    await redis.connect();
    const plans = (await readPlans(redis)).filter(p => p.id !== 'payg').map(p => ({
      id: p.id, name: p.name, price: Number(p.price) || 0, signupFee: Number(p.signupFee) || 0,
      maxClips: Number(p.maxClips) || 0, cameras: Number(p.cameras) || 0,
      included: { storedMinutes: Number(p.included?.storedMinutes) || 0, deliveredMinutes: Number(p.included?.deliveredMinutes) || 0, fileGB: Number(p.included?.fileGB) || 0 },
    }));
    // Each plan as an artist, a record label and a venue get it: name, price and what's included, in words;
    // site: one of the plans the site sells to that kind of account
    // How long sets are kept, on the cards only while it's on (Billing → Keep sets)
    useKeepWindow(await readRetention(redis).catch(() => null));
    const all = (await readPlans(redis)).filter(p => p.id !== 'payg');
    const byType = Object.fromEntries(['artist', 'label', 'venue'].map(t => [t, all.map(p => { const x = planForType(p, t); return { id: x.id, name: x.name, price: Number(x.price) || 0, signupFee: Number(x.signupFee) || 0, site: SITE_PLANS.some(([id, ty]) => id === x.id && ty === t), features: x.features || [] }; })]));
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=600');
    return res.status(200).json({ plans, byType });
  } catch (e) {
    console.error('[plans]', e.message);
    return res.status(500).json({ error: 'Plans unavailable' });
  } finally { await redis.quit().catch(() => {}); }
}
