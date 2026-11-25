import './_report.js';   // errors go to Rollbar
import { createClient } from 'redis';
import { backFrom } from './youtube-callback.js';

const CALLBACK_URI = 'https://local-assets.com/api/soundcloud-venue-callback';

export default async function handler(req, res) {
  const { code, state, error } = req.query;

  const redis = createClient({ url: (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL) });
  await redis.connect();
  try {
    const raw = state ? await redis.get(`sc_oauth_state:${state}`) : null;
    let saved = {}; try { saved = JSON.parse(raw || '{}') || {}; } catch {}
    const app = saved.app || null;
    if (error) { if (state) await redis.del(`sc_oauth_state:${state}`).catch(() => {}); return backFrom(res, 'soundcloud', 'denied', app); }
    if (!code || !state) return res.status(400).send('Missing parameters');
    if (!raw) return backFrom(res, 'soundcloud', 'expired', app);
    await redis.del(`sc_oauth_state:${state}`);

    const { venueSlug, codeVerifier } = saved;
    if (!venueSlug || !codeVerifier) return backFrom(res, 'soundcloud', 'error', app);

    // PKCE token exchange — secure.soundcloud.com endpoint
    const tokenRes = await fetch('https://secure.soundcloud.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type:    'authorization_code',
        client_id:     process.env.SOUNDCLOUD_CLIENT_ID,
        client_secret: process.env.SOUNDCLOUD_CLIENT_SECRET,
        redirect_uri:  CALLBACK_URI,
        code,
        code_verifier: codeVerifier,
      }),
    });

    const tokenData = await tokenRes.json();
    console.log('[soundcloud-venue-callback] token exchange status:', tokenRes.status, 'ok:', tokenRes.ok);
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error('[soundcloud-venue-callback] Token exchange failed:', JSON.stringify(tokenData));
      return backFrom(res, 'soundcloud', 'error', app);
    }

    await redis.set(`sc_tokens:${venueSlug}`, JSON.stringify({
      access_token:  tokenData.access_token,
      refresh_token: tokenData.refresh_token || '',
    }), { EX: 60 * 60 * 24 * 365 });

    console.log(`[soundcloud-venue-callback] Connected SoundCloud for venue: ${venueSlug}`);
    return backFrom(res, 'soundcloud', 'connected', app);
  } finally {
    await redis.quit();
  }
}
