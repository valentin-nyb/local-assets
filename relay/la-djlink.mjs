// local / assets Live Tracklist: the listener for the venue's decks. Part of the venue relay (la-camera-relay.mjs, and a™ for Mac): on the
// venue's DJ network it hears the Pioneer DJ / AlphaTheta players (CDJ-3000, CDJ-2000NXS2, XDJ…), and each track
// that plays on air for 30 seconds is sent to local-assets.com with when it started, so a recorded set has its
// tracklist. The relay only starts it for the accounts that have Pro DJ Link (the server says so).
//
// How: it joins the network as a virtual player (a number from 7 to 15, never one in use) so the players send
// it their status, and reads a track's title / artist / album / key from the player that has the media (its
// track database server, read only). It sends nothing else to the players and never controls them.
// The protocol isn't published by AlphaTheta; this follows the Deep Symmetry analysis (djl-analysis).
// Needs Node.js 18 or newer. Nothing else to install.
//
//   LA_DJLINK_PLAYER=<7-15>   the virtual player number, if the automatic one should be fixed
//   LA_DJLINK_SECONDS=<n>     seconds on air for a track to count (default 30)

import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';

const MAGIC = Buffer.from('5173707431576d4a4f4c', 'hex');   // "Qspt1WmJOL"
const ANNOUNCE_PORT = 50000, STATUS_PORT = 50002, DB_PORT_QUERY = 12523;
const KEEPALIVE_MS = 1500;
const PLAYED_MS = (Number(process.env.LA_DJLINK_SECONDS) || 30) * 1000;
const NAME = 'local-assets';

const ipNum = ip => ip.split('.').reduce((n, x) => (n * 256 + Number(x)) >>> 0, 0);
const numIp = n => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

// ── Track database server (dbserver on TCP): one short connection per track ──
const f1 = v => Buffer.from([0x0f, v & 255]);
const f2 = v => Buffer.from([0x10, (v >> 8) & 255, v & 255]);
const f4 = v => { const b = Buffer.alloc(5); b[0] = 0x11; b.writeUInt32BE(v >>> 0, 1); return b; };
function message(tx, type, args) {
  const tags = Buffer.alloc(12);
  args.forEach((_, i) => { tags[i] = 0x06; });   // every argument we send is a number
  return Buffer.concat([f4(0x872349ae), f4(tx), f2(type), f1(args.length), Buffer.from([0x14, 0, 0, 0, 12]), tags, ...args.map(f4)]);
}
// One field at o: { value, end } or null while more bytes are needed
function field(b, o) {
  if (o >= b.length) return null;
  const t = b[o];
  if (t === 0x0f) return o + 2 <= b.length ? { value: b[o + 1], end: o + 2 } : null;
  if (t === 0x10) return o + 3 <= b.length ? { value: b.readUInt16BE(o + 1), end: o + 3 } : null;
  if (t === 0x11) return o + 5 <= b.length ? { value: b.readUInt32BE(o + 1), end: o + 5 } : null;
  if (t === 0x14 || t === 0x26) {
    if (o + 5 > b.length) return null;
    const n = b.readUInt32BE(o + 1), bytes = t === 0x26 ? n * 2 : n, end = o + 5 + bytes;
    if (end > b.length) return null;
    if (t === 0x14) return { value: b.subarray(o + 5, end), end };
    const s = Buffer.from(b.subarray(o + 5, end)); s.swap16();   // UTF-16 big endian
    return { value: s.toString('utf16le').replace(/\u0000+$/, ''), end };
  }
  throw new Error('dbserver: unknown field 0x' + t.toString(16));
}
// One message at the start of b: { type, args, end } or null while more bytes are needed
function readMessage(b) {
  let o = 0; const head = [];
  for (let i = 0; i < 5; i++) { const x = field(b, o); if (!x) return null; head.push(x.value); o = x.end; }
  if (head[0] !== 0x872349ae) throw new Error('dbserver: lost the message start');
  const args = [];
  for (let i = 0; i < head[3]; i++) { const x = field(b, o); if (!x) return null; args.push(x.value); o = x.end; }
  return { tx: head[1], type: head[2], args, end: o };
}

function connectTo(ip, port, ms = 4000) {
  return new Promise((ok, bad) => {
    const s = net.connect({ host: ip, port });
    const t = setTimeout(() => { s.destroy(); bad(new Error('timeout')); }, ms);
    s.once('connect', () => { clearTimeout(t); ok(s); });
    s.once('error', e => { clearTimeout(t); bad(e); });
  });
}
// Reads from a socket: next(n) bytes, or nextMessage()
function reader(s, ms = 5000) {
  let buf = Buffer.alloc(0), wake = null, failed = null;
  s.on('data', d => { buf = Buffer.concat([buf, d]); if (wake) wake(); });
  s.on('error', e => { failed = e; if (wake) wake(); });
  s.on('close', () => { failed = failed || new Error('closed'); if (wake) wake(); });
  const wait = () => new Promise((ok, bad) => {
    const t = setTimeout(() => { wake = null; bad(new Error('timeout')); }, ms);
    wake = () => { clearTimeout(t); wake = null; ok(); };
  });
  return {
    async bytes(n) { while (buf.length < n) { if (failed) throw failed; await wait(); } const out = buf.subarray(0, n); buf = buf.subarray(n); return out; },
    async message() {
      for (;;) {
        const m = readMessage(buf);
        if (m) { buf = buf.subarray(m.end); return m; }
        if (failed) throw failed;
        await wait();
      }
    },
  };
}

async function dbServerPort(ip) {
  const s = await connectTo(ip, DB_PORT_QUERY);
  try {
    const q = Buffer.alloc(19); q.writeUInt32BE(15, 0); q.write('RemoteDBServer\u0000', 4, 'ascii');
    s.write(q);
    return (await reader(s).bytes(2)).readUInt16BE(0);
  } finally { s.destroy(); }
}

// Menu item types in a track's metadata
const ITEM = { 0x02: 'album', 0x04: 'title', 0x06: 'genre', 0x07: 'artist', 0x0b: 'duration', 0x0d: 'bpm', 0x0e: 'label', 0x0f: 'key', 0x28: 'originalArtist', 0x29: 'remixer' };

// A track's metadata from the player that has its media. asking: the player number we ask as.
async function trackMetadata({ ip, asking, slot, trackType, id }) {
  const port = await dbServerPort(ip);
  const s = await connectTo(ip, port);
  try {
    const r = reader(s);
    s.write(f4(1));                         // greeting
    await r.bytes(5);
    s.write(message(0xfffffffe, 0x0000, [asking]));   // set up as that player
    await r.message();
    // rekordbox-analysed tracks, else an unanalysed file
    const dmst = ((asking & 255) << 24) | (1 << 16) | ((slot & 255) << 8) | (trackType & 255);
    s.write(message(1, trackType === 1 ? 0x2002 : 0x2202, [dmst, id >>> 0]));
    const avail = await r.message();
    const count = Number(avail.args[1]) || 0;
    if (avail.type !== 0x4000 || !count || count > 64) throw new Error('no metadata (' + avail.type.toString(16) + ')');
    s.write(message(2, 0x3000, [dmst, 0, count, 0, count, 0]));   // render the menu: header, items, footer
    const out = {};
    for (let i = 0; i < count + 2; i++) {
      const m = await r.message();
      if (m.type === 0x4201) break;
      if (m.type !== 0x4101) continue;
      const kind = ITEM[Number(m.args[6]) & 0xffff];
      if (!kind) continue;
      if (kind === 'duration') out.duration = Number(m.args[1]) || 0;
      else if (kind === 'bpm') out.bpm = (Number(m.args[1]) || 0) / 100;
      else out[kind] = String(m.args[3] || '').trim();
    }
    s.write(message(0xfffffffe, 0x0100, []));   // done
    return out;
  } finally { s.destroy(); }
}

// ── The listener ──
//   onPlay(play)   a track played on air long enough: { at, deck, title, artist, album, label, genre, key, bpm, duration }
export function startDjLink({ onPlay, log = (...a) => console.log(...a) }) {
  const devices = new Map();   // number → { n, name, ip, type, at }
  const decks = new Map();     // player number → what's on it
  const meta = new Map();      // "player:slot:type:id" → metadata (or a promise)
  let me = null;               // { number, ip, mac, broadcast }
  let lastPlay = 0, lastError = '', stopped = false;
  const timers = [];

  const announce = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const status = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const fail = (where, e) => { lastError = where + ': ' + e.message; log('Live Tracklist', lastError); };
  announce.on('error', e => fail('network', e));
  status.on('error', e => fail('status', e));

  // Devices announce themselves on 50000 (keep-alive, type 0x06)
  announce.on('message', (m, rinfo) => {
    if (m.length < 0x36 || !m.subarray(0, 10).equals(MAGIC) || m[0x0a] !== 0x06) return;
    const n = m[0x24];
    if (me && n === me.number && rinfo.address === me.ip) return;   // ourselves
    const known = devices.has(n);
    devices.set(n, { n, name: m.subarray(0x0c, 0x20).toString('ascii').replace(/\u0000+$/, '').trim(), ip: numIp(m.readUInt32BE(0x2c)), type: m[0x34], at: Date.now() });
    if (!known) log('Live Tracklist: found', devices.get(n).name || 'device', n, 'at', devices.get(n).ip);
  });

  // Our address on the DJ network: the interface in the same subnet as the players
  function pickInterface() {
    const dev = [...devices.values()][0];
    if (!dev) return null;
    const d = ipNum(dev.ip);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
        const mask = ipNum(a.netmask), ip = ipNum(a.address);
        if ((ip & mask) >>> 0 !== (d & mask) >>> 0) continue;
        return { ip: a.address, mac: a.mac, broadcast: numIp(((ip & mask) | (~mask >>> 0)) >>> 0) };
      }
    }
    return null;
  }

  function keepAlive() {
    const b = Buffer.alloc(0x36);
    MAGIC.copy(b, 0);
    b[0x0a] = 0x06;
    b.write(NAME, 0x0c, 'ascii');
    b[0x20] = 0x01; b[0x21] = 0x02; b.writeUInt16BE(0x36, 0x22);
    b[0x24] = me.number; b[0x25] = 0x01;
    String(me.mac || '00:00:00:00:00:00').split(':').forEach((x, i) => { b[0x26 + i] = parseInt(x, 16) || 0; });
    b.writeUInt32BE(ipNum(me.ip), 0x2c);
    b[0x30] = 0x01; b[0x34] = 0x01;
    return b;
  }

  // Join once players have been heard: a free virtual player number, then a keep-alive every 1.5 s
  function join() {
    if (me || stopped) return;
    const players = [...devices.values()].filter(d => d.n >= 1 && d.n <= 6);
    if (!players.length) return;
    const nic = pickInterface();
    if (!nic) { lastError = 'no network interface on the DJ network'; return; }
    const want = Number(process.env.LA_DJLINK_PLAYER);
    const number = want >= 7 && want <= 15 && !devices.has(want) ? want : [7, 8, 9, 10, 11, 12, 13, 14, 15].find(n => !devices.has(n));
    if (!number) { lastError = 'no free player number'; return; }
    me = { number, ...nic };
    log('Live Tracklist: listening as player', number, 'on', nic.ip, '-', players.length, 'player' + (players.length === 1 ? '' : 's'));
    announce.setBroadcast(true);
    const send = () => { if (!stopped) announce.send(keepAlive(), ANNOUNCE_PORT, me.broadcast, e => { if (e) fail('keep-alive', e); }); };
    send();
    timers.push(setInterval(send, KEEPALIVE_MS));
  }

  // The number we ask a player's database as: a real player (1-6) other than the one asked, as the players
  // only answer those; our own number when there's no other
  function askingAs(target) {
    const other = [...devices.values()].map(d => d.n).filter(n => n >= 1 && n <= 6 && n !== target).sort((a, b) => a - b)[0];
    return other || me.number;
  }

  function metadataFor(st) {
    const k = st.loadedFrom + ':' + st.slot + ':' + st.trackType + ':' + st.id;
    if (meta.has(k)) return meta.get(k);
    const dev = devices.get(st.loadedFrom);
    // Not on the network yet (or the player that has the media isn't known yet): asked again when the track counts
    if (!me || !dev) return Promise.resolve({});
    // Only rekordbox (1) and unanalysed (2) tracks on SD (2), USB (3) or a rekordbox collection (4) have details
    if (![1, 2].includes(st.trackType) || ![2, 3, 4].includes(st.slot)) return Promise.resolve({});
    const p = trackMetadata({ ip: dev.ip, asking: askingAs(st.loadedFrom), slot: st.slot, trackType: st.trackType, id: st.id })
      .catch(e => { log('Live Tracklist: no track details from player', st.loadedFrom, '-', e.message); meta.delete(k); return {}; });
    meta.set(k, p);
    if (meta.size > 500) meta.delete(meta.keys().next().value);
    return p;
  }

  // Players send their status to 50002 (type 0x0a) a few times a second
  status.on('message', m => {
    if (m.length < 0xa0 || !m.subarray(0, 10).equals(MAGIC) || m[0x0a] !== 0x0a) return;
    const now = Date.now();
    const st = { deck: m[0x21], loadedFrom: m[0x28], slot: m[0x29], trackType: m[0x2a], id: m.readUInt32BE(0x2c), play: m[0x7b], flags: m[0x89], bpm: m.readUInt16BE(0x92) / 100 };
    if (!(st.deck >= 1 && st.deck <= 6)) return;
    const key = st.id ? st.loadedFrom + ':' + st.slot + ':' + st.trackType + ':' + st.id : '';
    let d = decks.get(st.deck);
    if (!d || d.key !== key) { d = { key, first: 0, onAir: 0, last: now, sent: false }; decks.set(st.deck, d); if (key) metadataFor(st); }
    const playing = !!(st.flags & 0x40) || st.play === 3 || st.play === 4;
    // With a DJM on the network a track counts while its channel is on air; without one, while it plays
    const mixer = [...devices.values()].some(x => x.type === 0x03 || x.n === 33);
    const audible = key && playing && (!mixer || !!(st.flags & 0x08));
    if (audible) {
      if (!d.first) d.first = now;
      d.onAir += Math.min(now - d.last, 1000);
    }
    d.last = now;
    if (audible && !d.sent && d.onAir >= PLAYED_MS) {
      d.sent = true;
      const at = d.first;
      metadataFor(st).then(x => {
        lastPlay = Date.now();
        const play = { at, deck: st.deck, title: x.title || '', artist: x.artist || '', album: x.album || '', label: x.label || '', genre: x.genre || '',
          key: x.key || '', bpm: x.bpm || st.bpm || 0, duration: x.duration || 0, remixer: x.remixer || '' };
        log('Live Tracklist: deck', st.deck, '-', (play.artist ? play.artist + ' - ' : '') + (play.title || 'track ' + st.id));
        try { onPlay(play); } catch (e) { fail('send', e); }
      });
    }
  });

  try { announce.bind(ANNOUNCE_PORT); status.bind(STATUS_PORT); }
  catch (e) { fail('network', e); }
  timers.push(setInterval(() => {
    // Devices that stopped announcing are gone (and we join again if all of them went)
    const now = Date.now();
    for (const [n, d] of devices) if (now - d.at > 10000) { devices.delete(n); decks.delete(n); log('Live Tracklist: lost', d.name || 'device', n); }
    if (me && ![...devices.values()].some(d => d.n >= 1 && d.n <= 6)) { timers.splice(1).forEach(clearInterval); me = null; }
    join();
  }, 3000));

  return {
    status() {
      return { number: me ? me.number : 0, players: [...devices.values()].filter(d => d.n >= 1 && d.n <= 6).map(d => ({ n: d.n, name: d.name })),
        mixer: [...devices.values()].some(x => x.type === 0x03 || x.n === 33), error: lastError, lastPlay };
    },
    stop() {
      stopped = true;
      timers.forEach(clearInterval);
      try { announce.close(); } catch (_) {}
      try { status.close(); } catch (_) {}
    },
  };
}
