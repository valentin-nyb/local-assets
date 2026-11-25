// Pro DJ Link: the tracks played on the venue's CDJs / XDJs, picked up by the venue relay on its Mac
// (relay/la-djlink.mjs) and kept per account, so each recorded set shows what was played and when.
// On for the accounts listed here (or in the DJLINK_ACCOUNTS env var, comma separated slugs).

const DEFAULT_ACCOUNTS = ['the-nest'];

export function djlinkAccounts() {
  const env = String(process.env.DJLINK_ACCOUNTS || '').split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  return env.length ? env : DEFAULT_ACCOUNTS;
}
export const djlinkOn = slug => !!slug && djlinkAccounts().includes(String(slug).toLowerCase());

export const playsKey = slug => `djlink_plays:${slug}`;      // sorted set: score = when the track went on air (ms), member = JSON
export const djStatusKey = slug => `djlink_seen:${slug}`;    // what the relay last saw on the DJ network
export const KEEP_MS = 400 * 86400e3;                        // a year and a bit of tracklists

const str = (v, n = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

// One play as the relay sent it → what's kept (anything else is dropped)
export function cleanPlay(p, now = Date.now()) {
  if (!p || typeof p !== 'object') return null;
  const at = Math.round(Number(p.at));
  if (!Number.isFinite(at) || at < now - 3 * 86400e3 || at > now + 600e3) return null;
  const deck = Math.round(Number(p.deck));
  if (!(deck >= 1 && deck <= 16)) return null;
  const bpm = Math.round(Number(p.bpm) * 10) / 10;
  const duration = Math.round(Number(p.duration));
  return {
    at, deck,
    title: str(p.title), artist: str(p.artist), album: str(p.album), label: str(p.label, 120), genre: str(p.genre, 80),
    key: str(p.key, 12), bpm: bpm > 0 && bpm < 400 ? bpm : 0, duration: duration > 0 && duration < 6 * 3600 ? duration : 0,
  };
}
