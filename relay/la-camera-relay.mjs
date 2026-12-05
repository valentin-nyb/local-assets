#!/usr/bin/env node
// local / assets camera relay. Runs on a computer at the venue (the Mac mini) and passes the
// Camera Control commands from local-assets.com to the OBSBOT cameras on the venue network.
//
//   LA_RELAY_KEY=<key from Camera Control> node la-camera-relay.mjs
//
// a™ for Mac has this relay built in (electron-app/main.js); this file is for a computer without a™.
// It only sends OBSBOT VISCA commands, only to cameras on the local network (UDP 52381), and
// stops a camera that is moving if the connection to local-assets.com drops.
// Needs Node.js 18 or newer. Nothing else to install.

import dgram from 'node:dgram';
import fs from 'node:fs';

import { pathToFileURL } from 'node:url';

const VERSION = '1.3.0';
const PORT = 52381;           // VISCA over IP
const HOLD_MS = 1500;         // a movement stops when the dashboard stops refreshing it

const stamp = () => new Date().toISOString().slice(11, 19);
const privateHost = h => /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/.test(h);
const validPayload = b => Array.isArray(b) && b.length >= 4 && b.length <= 16 && b[0] === 0x81 && b[b.length - 1] === 0xff && b.every(x => Number.isInteger(x) && x >= 0 && x <= 255);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The relay: camera commands from Camera Control to the OBSBOT cameras on this network, and the
// multi-camera edits rendered on this Mac. Run from Terminal (below) or built into a™ for Mac, which
// passes its own sign-in (auth), its ffmpeg (through multicam.configure) and a name for its version.
//   auth()      the Authorization value: the relay key, or a™'s sign-in token ('' while signed out)
//   multicam    the la-multicam.mjs module, or null
//   remoteOnly  wait for camera commands only while the account has network cameras (a™)
//   djlink      the la-djlink.mjs module (Live Tracklist from the decks on the network), or null; started only when the account has it
export function startRelay({ auth, base = 'https://local-assets.com', version = VERSION, agent = 'la-camera-relay', multicam = null, djlink = null, remoteOnly = false, log = (...a) => console.log(stamp(), ...a) }) {
  base = base.replace(/\/$/, '');
  const canRender = !!(multicam && multicam.canRender());
  let stopped = false, remote = !remoteOnly;
  const timers = [];

  // ── UDP to the cameras ──
  const sock = dgram.createSocket('udp4');
  const seq = new Map();        // camera → VISCA over IP sequence number
  const reachable = new Set();  // cameras that answered
  sock.on('message', (_m, r) => { if (r.port === PORT) reachable.add(r.address); });
  sock.on('error', e => log('udp error', e.message));
  sock.bind();

  function packet(type, payload, n) {
    const h = Buffer.alloc(8);
    h.writeUInt16BE(type, 0);
    h.writeUInt16BE(payload.length, 2);
    h.writeUInt32BE(n >>> 0, 4);
    return Buffer.concat([h, Buffer.from(payload)]);
  }
  function send(ip, payload) {
    if (!seq.has(ip)) {
      // First contact: reset the camera's sequence counter
      seq.set(ip, 1);
      sock.send(packet(0x0200, [0x01], 0), PORT, ip);
    }
    const n = seq.get(ip);
    seq.set(ip, n + 1);
    sock.send(packet(0x0100, payload, n), PORT, ip);
  }

  // Movements (pan/tilt drive, zoom) keep going until a stop. Each one is refreshed by the dashboard
  // while the button is held; if the refreshes stop coming, the relay stops the camera itself.
  const holds = new Map();
  const kindOf = b => (b[2] === 0x06 && b[3] === 0x01 ? 'move' : b[2] === 0x04 && b[3] === 0x07 ? 'zoom' : null);
  const stopBytes = (kind, b) => (kind === 'move' ? [0x81, 0x01, 0x06, 0x01, b[4] || 1, b[5] || 1, 0x03, 0x03, 0xff] : [0x81, 0x01, 0x04, 0x07, 0x00, 0xff]);
  function run(cmd) {
    const { ip, bytes, hold } = cmd || {};
    if (!privateHost(String(ip)) || !validPayload(bytes)) { log('ignored a command that is not for a camera on this network'); return; }
    const kind = kindOf(bytes);
    if (kind) {
      const k = ip + ':' + kind;
      clearTimeout(holds.get(k));
      holds.delete(k);
      if (hold) holds.set(k, setTimeout(() => { holds.delete(k); send(ip, stopBytes(kind, bytes)); }, HOLD_MS));
    }
    send(ip, bytes);
  }
  function stopMoving() {
    for (const [k, t] of holds) { clearTimeout(t); const [ip, kind] = k.split(':'); send(ip, stopBytes(kind, [])); }
    holds.clear();
  }

  // ── local-assets.com ──
  async function headers() {
    const a = await auth();
    // Header values must be plain ASCII: "a™ 1.1.7" made every request throw before it left the Mac (silently),
    // so a™'s relay never reached the site and multi-camera edits waited for ever
    const ua = (agent + '/' + version).replace(/\u2122/g, 'TM').replace(/[^\x20-\x7e]/g, '');
    return a ? { Authorization: 'Bearer ' + a, 'Content-Type': 'application/json', 'User-Agent': ua } : null;
  }

  // ── Pro DJ Link: the tracks played on the venue's players, sent as they count (kept here until they're sent) ──
  let dj = null;
  const plays = [];
  const queuePlay = p => { plays.push(p); if (plays.length > 500) plays.shift(); sendPlays(); };
  async function sendPlays() {
    if (!plays.length) return;
    try {
      const h = await headers();
      if (!h) return;
      const batch = plays.slice(0, 50);
      const r = await fetch(base + '/api/djlink', { method: 'POST', headers: h, body: JSON.stringify({ plays: batch }), signal: AbortSignal.timeout(10000) });
      if (r.ok || r.status === 403) plays.splice(0, batch.length);   // kept (or the account doesn't have it)
    } catch (e) { /* tried again with the next heartbeat */ }
  }
  function djlinkOn(on) {
    if (!djlink || stopped) return;
    if (on && !dj) {
      try { dj = djlink.startDjLink({ onPlay: queuePlay, log }); }
      catch (e) { log('Live Tracklist could not start:', e.message); }
    } else if (!on && dj) { dj.stop(); dj = null; log('Live Tracklist: off'); }
  }

  async function heartbeat() {
    try {
      const h = await headers();
      if (!h) return;
      const r = await fetch(base + '/api/camera-relay', { method: 'POST', headers: h, body: JSON.stringify({ version, reachable: [...reachable], render: canRender, editing: editing || '', djlink: dj ? dj.status() : undefined }), signal: AbortSignal.timeout(10000) });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        if (remoteOnly) remote = !!d.remote;
        djlinkOn(!!d.djlink);
      }
      sendPlays();
    } catch (e) { /* the poll loop reports connection problems */ }
  }

  // One edit at a time; the camera commands keep flowing while it renders. The heartbeat says which edit
  // this Mac is on, so the platform can tell a long silent step (a big download) from a™ having stopped.
  let editing = '';
  async function editLoop() {
    if (!multicam || !canRender || editing || stopped) return;
    try {
      const h = await headers();
      if (!h) return;
      const r = await fetch(base + '/api/camera-relay?job=1', { headers: h, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return;
      const { job } = await r.json();
      if (!job) return;
      editing = job.id;
      log('multi-camera edit', job.artist, job.date, '-', job.sources.length, 'cameras');
      let lastSent = 0, last = {};
      const report = async body => {
        const now = Date.now();
        if (!body.status) last = body;
        if (!body.status && now - lastSent < 10000) return;
        lastSent = now;
        const hh = await headers() || h;
        return fetch(base + '/api/camera-relay?job=1', { method: 'POST', headers: hh, body: JSON.stringify({ id: job.id, status: 'running', ...body }), signal: AbortSignal.timeout(15000) }).catch(() => {});
      };
      // Steps that take long without progress (downloading a long 4K camera) still report every 2 minutes
      const keep = setInterval(() => { if (Date.now() - lastSent > 110e3) { lastSent = 0; report(last); } }, 120e3);
      try { await multicam.runEdit(job, report); log('multi-camera edit uploaded'); }
      catch (e) { log('multi-camera edit failed:', e.message); await report({ status: 'failed', stage: 'Failed', pct: 0, message: e.message }); }
      finally { clearInterval(keep); }
    } catch (e) { /* the poll loop reports connection problems */ }
    finally { editing = ''; }
  }

  async function loop() {
    let failures = 0;
    log('local / assets™ camera relay', version, 'connecting to', base);
    heartbeat();
    timers.push(setInterval(heartbeat, 30000));
    if (multicam) { log(canRender ? 'multi-camera edits: ready' : 'multi-camera edits: install ffmpeg (brew install ffmpeg)'); timers.push(setInterval(editLoop, 60000)); editLoop(); }
    while (!stopped) {
      try {
        const h = remote ? await headers() : null;
        if (!h) { await sleep(15000); continue; }   // signed out, or nothing to steer: look again soon
        const r = await fetch(base + '/api/camera-relay?wait=1', { headers: h, signal: AbortSignal.timeout(28000) });
        if (r.status === 401 || r.status === 403) {
          const d = await r.json().catch(() => ({}));
          log('relay refused:', d.error || r.status, '- trying again in 60 s');
          await sleep(60000);
          continue;
        }
        if (!r.ok) throw new Error('server ' + r.status);
        const { commands = [] } = await r.json();
        if (failures) log('connected');
        failures = 0;
        for (const c of commands) run(c);
      } catch (e) {
        if (e.name === 'TimeoutError') continue;
        failures++;
        // Connection lost: anything moving is stopped
        stopMoving();
        if (failures === 1 || failures % 20 === 0) log('connection problem:', e.message);
        await sleep(Math.min(15000, 1000 * failures));
      }
    }
  }

  loop();
  return {
    get editing() { return editing; },
    stop() { stopped = true; timers.forEach(clearInterval); stopMoving(); if (dj) { dj.stop(); dj = null; } try { sock.close(); } catch (_) {} },
  };
}

// From Terminal: LA_RELAY_KEY=<key> node la-camera-relay.mjs
const runDirectly = (() => { try { return !!process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; } })();
if (runDirectly) {
  const KEY = (process.env.LA_RELAY_KEY || process.argv[2] || '').trim();
  if (!KEY) {
    console.error('Set LA_RELAY_KEY to the relay key from Camera Control on local-assets.com.');
    process.exit(1);
  }
  // Multi-camera edits (la-multicam.mjs, next to this file): rendered on this Mac when the platform asks
  let multicam = null;
  try { if (fs.existsSync(new URL('./la-multicam.mjs', import.meta.url))) multicam = await import('./la-multicam.mjs'); } catch (e) { console.error('multi-camera edits unavailable:', e.message); }
  // Pro DJ Link tracklists (la-djlink.mjs, next to this file): on when the account has them
  let djlink = null;
  try { if (fs.existsSync(new URL('./la-djlink.mjs', import.meta.url))) djlink = await import('./la-djlink.mjs'); } catch (e) { console.error('Live Tracklist unavailable:', e.message); }
  startRelay({ auth: async () => KEY, base: process.env.LA_URL || 'https://local-assets.com', multicam, djlink });
}
