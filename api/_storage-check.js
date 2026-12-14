import crypto from 'crypto';

// Whether an account's video storage is switched off by its host (an unpaid invoice on the host's side locks it:
// every list, live stream and clip answers 402). Asked once per 10 minutes per storage, for the banner every page
// shows (nav-component.js, from api/billing.js ?status=1). A failed check isn't taken as locked.
const keyOf = auth => 'mux_state:' + crypto.createHash('sha1').update(String(auth)).digest('hex').slice(0, 16);

export async function storageLocked(redis, auth) {
  if (!auth) return false;
  const k = keyOf(auth), was = await redis.get(k).catch(() => null);
  if (was) return was === 'locked';
  let state;
  try {
    const r = await fetch('https://api.mux.com/video/v1/assets?limit=1', { headers: { Authorization: auth }, signal: AbortSignal.timeout(5000) });
    state = r.status === 402 ? 'locked' : 'ok';
  } catch { return false; }
  await redis.set(k, state, { EX: 600 }).catch(() => {});
  return state === 'locked';
}
