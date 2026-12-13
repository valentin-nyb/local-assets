// The every-minute camera job (api/camera-schedule.js) for many clients at once.
// Clients run a few at a time, so one slow client (a calendar link taking 20 s, the video host answering slowly)
// only holds its own place, never everyone after it. Past the deadline no new client is started: they're done
// next minute, and the order is shuffled every minute so it's never the same clients left for last.

export async function eachClient(items, fn, { limit = 16, deadlineMs = 100e3, start = Date.now() } = {}) {
  const queue = shuffle([...items]);
  const out = { done: 0, late: [], failed: [] };
  const worker = async () => {
    for (let item; (item = queue.shift()) !== undefined;) {
      if (Date.now() - start > deadlineMs) { out.late.push(item); continue; }
      try { await fn(item); out.done++; }
      catch (e) { out.failed.push(item); console.error('[each-client]', item, e?.message || e); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(0, Math.min(limit, queue.length)) }, worker));
  return out;
}

// Runs fn only if no other run holds this client's lock (a minute that ran long is still on it): never two runs
// starting or stopping the same cameras. The lock ends with the run, or after `sec` if the run was cut off.
// Returns false when the client was busy.
export async function withLock(redis, key, sec, fn) {
  const token = Math.random().toString(36).slice(2);
  if (!(await redis.set(key, token, { NX: true, EX: sec }))) return false;
  try { await fn(); }
  finally { if ((await redis.get(key).catch(() => null)) === token) await redis.del(key).catch(() => {}); }
  return true;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
