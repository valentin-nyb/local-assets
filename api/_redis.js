import { createClient } from 'redis';

// One database connection per running function, kept between requests.
// Opening a connection for every request cost several extra commands each time (logging in, naming the client,
// closing), and Upstash bills every command. redisClient() hands out a stand-in for the shared connection that
// works like a client of its own: connect() waits for the shared one, quit()/disconnect() only wait for this
// request's own commands to finish (the connection stays open for the next request), and duplicate() still
// gives a real connection of its own (for a blocking wait such as BLPOP).
const url = () => process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL;
const options = () => ({
  url: url(),
  disableClientInfo: true,          // no CLIENT SETINFO commands on connect
  socket: {
    connectTimeout: 5000, keepAlive: true,
    // A few quick retries; then commands fail instead of waiting forever, and the next request connects afresh
    reconnectStrategy: n => (n > 4 ? new Error('Redis unreachable') : Math.min(150 * (n + 1), 1000)),
  },
});

let shared = null, connecting = null, lastUse = 0;
const IDLE_CHECK_MS = 60e3;

function fresh() {
  const c = createClient(options());
  c.on('error', e => console.warn('[redis]', e?.message || e));
  c.on('end', () => { if (shared === c) shared = null; });
  return c;
}

async function connected() {
  if (shared && shared.isOpen && Date.now() - lastUse > IDLE_CHECK_MS) {
    // Unused for a while (the function may have been paused): make sure the connection still answers
    const ok = await Promise.race([shared.ping().then(() => true, () => false), new Promise(r => setTimeout(() => r(false), 1500))]);
    if (!ok) { try { shared.destroy(); } catch {} shared = null; }
  }
  if (!shared) shared = fresh();
  if (!shared.isOpen) {
    const c = shared;
    connecting = connecting || c.connect().then(() => c, e => { if (shared === c) shared = null; throw e; }).finally(() => { connecting = null; });
    await connecting;
  }
  lastUse = Date.now();
  return shared;
}

const CLOSE = new Set(['quit', 'disconnect', 'close', 'destroy']);
const EVENTS = new Set(['on', 'once', 'off', 'addListener', 'removeListener', 'removeAllListeners']);

export function redisClient() {
  let client = null;
  const pending = new Set();
  const handle = new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return undefined;                        // not a promise
      if (prop === 'connect') return async () => { client = await connected(); return handle; };
      if (CLOSE.has(prop)) return async () => { await Promise.allSettled([...pending]); };
      if (EVENTS.has(prop)) return () => handle;                    // errors are logged once, on the shared connection
      if (prop === 'duplicate') return () => createClient(options()).on('error', e => console.warn('[redis dup]', e?.message || e));
      const target = client || (shared && shared.isOpen ? shared : null);
      if (!target) throw new Error('Redis used before connect()');
      lastUse = Date.now();
      const v = target[prop];
      if (typeof v !== 'function') return v;
      return (...args) => {
        const out = v.apply(target, args);
        if (out && typeof out.then === 'function') { pending.add(out); out.then(() => pending.delete(out), () => pending.delete(out)); }
        return out;
      };
    },
  });
  return handle;
}
