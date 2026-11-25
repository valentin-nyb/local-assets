import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { appHandoffPage } from './google-callback.js';

const REDIRECT_URI = 'https://local-assets.com/api/youtube-callback';

// Back to where Connect was pressed: the a™ app (Google opened outside it: a page that opens the app, which
// shows it connected), or the Overview in this browser
export function backFrom(res, platform, result, app) {
  if (app) {
    const name = platform === 'youtube' ? 'YouTube' : 'SoundCloud';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(appHandoffPage(`localassets://connected?p=${platform}&r=${result}`, {
      title: result === 'connected' ? name + ' connected' : name,
      eyebrow: result === 'connected' ? name + ' connected' : name + ' not connected',
      lead: result === 'connected' ? 'a™ is opening, with ' + name + ' connected. You can close this tab.' : 'a™ is opening. Press Connect on ' + name + ' there to try again.',
    }));
  }
  res.writeHead(302, { Location: `/dashboard?${platform}=${result}` });
  return res.end();
}

export default async function handler(req, res) {
  const { code, state, error } = req.query;

  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  await redis.connect();
  try {
    const app = state ? await redis.get(`yt_oauth_app:${state}`).catch(() => null) : null;
    if (state) await redis.del(`yt_oauth_app:${state}`).catch(() => {});
    if (error) return backFrom(res, 'youtube', 'denied', app);
    if (!code || !state) return res.status(400).send('Missing parameters');

    const venueSlug = await redis.get(`yt_oauth_state:${state}`);
    if (!venueSlug) return backFrom(res, 'youtube', 'expired', app);
    await redis.del(`yt_oauth_state:${state}`);

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id:     process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri:  REDIRECT_URI,
        grant_type:    'authorization_code',
      }),
    });

    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.access_token) {
      console.error('[youtube-callback] Token exchange failed:', tokens);
      return backFrom(res, 'youtube', 'error', app);
    }

    await redis.set(`youtube_token:${venueSlug}`, JSON.stringify({
      access_token:  tokens.access_token,
      refresh_token: tokens.refresh_token || '',
      expires_at:    Date.now() + (tokens.expires_in || 3600) * 1000,
    }), { EX: 60 * 60 * 24 * 365 });

    console.log(`[youtube-callback] Connected YouTube for venue: ${venueSlug}`);
    return backFrom(res, 'youtube', 'connected', app);
  } finally {
    await redis.quit();
  }
}
