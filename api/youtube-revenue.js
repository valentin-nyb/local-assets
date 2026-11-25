import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { platformSlug, getWebSessionAuth } from './_venues.js';

async function refreshAccessToken(redis, venueSlug, stored) {
  if (!stored.refresh_token) return null;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: stored.refresh_token,
      grant_type:    'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) return null;
  const updated = { ...stored, access_token: data.access_token, expires_at: Date.now() + (data.expires_in || 3600) * 1000 };
  await redis.set(`youtube_token:${venueSlug}`, JSON.stringify(updated), { EX: 60 * 60 * 24 * 365 });
  return updated;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://local-assets.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-User-Email');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });

  const venueSlug = platformSlug(session);
  if (!venueSlug) return res.status(200).json({ connected: false, revenue: 0, views: 0 });

  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  await redis.connect();
  try {
    const raw = await redis.get(`youtube_token:${venueSlug}`);
    if (!raw) return res.status(200).json({ connected: false, revenue: 0, views: 0 });

    let stored = JSON.parse(raw);
    if (Date.now() > stored.expires_at - 60000) {
      stored = await refreshAccessToken(redis, venueSlug, stored);
      if (!stored) return res.status(200).json({ connected: false, error: 'token_expired', revenue: 0, views: 0 });
    }

    const authHeader = { Authorization: `Bearer ${stored.access_token}` };
    const timeout    = { signal: AbortSignal.timeout(15000) };

    // Total all-time views via Data API (youtube.readonly scope — no restricted scope needed)
    let totalViews = 0;
    let channel = null;
    const channelRes = await fetch(
      `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true`,
      { headers: authHeader, ...timeout }
    );
    if (channelRes.ok) {
      const channelData = await channelRes.json();
      const item  = channelData.items?.[0];
      const stats = item?.statistics;
      if (stats) totalViews = Number(stats.viewCount) || 0;
      if (item) channel = {
        title:  item.snippet?.title || '',
        avatar: item.snippet?.thumbnails?.default?.url || '',
        videos: Number(stats?.videoCount) || 0,
      };
      console.log('[youtube-revenue] channel stats:', stats);
    } else {
      const err = await channelRes.json().catch(() => ({}));
      console.error('[youtube-revenue] channels API error:', err.error?.message);
    }

    // Revenue requires yt-analytics.readonly (restricted scope + YPP) — skip for now
    const revenue = 0;

    return res.status(200).json({
      connected: true,
      revenue:   Math.round(revenue * 100) / 100,
      views:     totalViews,
      channel,
      currency:  'GBP',
    });
  } finally {
    await redis.quit();
  }
}
