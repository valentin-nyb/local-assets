// This Mac: cameras and the mixer plugged into the computer, streamed straight to their Camera Control
// slots by the app's own ffmpeg, so no OBS is needed.
// - Devices are found with AVFoundation (polled, so plugging in or out shows within seconds).
// - Each link (a Camera Control slot ← a device on this Mac) streams to that slot's Mux live stream.
//   Outside a set the calendar keeps the stream closed, so Mux refuses the connection: the link waits
//   and tries again until the set opens it, then records, exactly as an OBSBOT left on all night.
// - Stream keys are kept only encrypted by the macOS Keychain (safeStorage) and never written to logs.
const { app, safeStorage, powerSaveBlocker, systemPreferences, net, session, BrowserWindow, ipcMain } = require('electron')
const { spawn, execFile } = require('child_process')
const path = require('path')
const fs = require('fs')

const FFMPEG = app.isPackaged ? path.join(process.resourcesPath, 'ffmpeg') : path.join(__dirname, 'vendor', process.arch, 'ffmpeg')
const net_ = require('net'), tls = require('tls')
// RTMPS without ffmpeg's own TLS (the bundled build uses macOS SecureTransport, which stalls on long
// uploads): ffmpeg sends plain RTMP to a relay on this Mac (127.0.0.1 only), and the app carries it to
// Mux inside TLS with Node's OpenSSL. The stream key only ever leaves this Mac encrypted.
const MUX_HOST = 'global-live.mux.com'
let relayPort = 0
const relayReady = new Promise(resolve => {
  const server = net_.createServer(local => {
    local.setNoDelay(true)
    const remote = tls.connect({ host: MUX_HOST, port: 443, servername: MUX_HOST })
    remote.setNoDelay(true)
    local.pipe(remote); remote.pipe(local)
    const end = () => { local.destroy(); remote.destroy() }
    local.on('error', end); remote.on('error', end); local.on('close', end); remote.on('close', end)
  })
  server.listen(0, '127.0.0.1', () => { relayPort = server.address().port; resolve() })
})
const ingest = () => `rtmp://127.0.0.1:${relayPort}/app/`
// How often to look for cameras plugged in or out. Each look opens the Mac's camera system (AVFoundation):
// every 4 s kept the camera privacy service (tccd), the audio service and Continuity Camera busy and slowed
// the whole Mac. Every 15 s with a camera linked here; every 60 s when none is.
const POLL_MS = 15000
const POLL_IDLE_MS = 60000
const RETRY_WAITING_MS = 20000      // the slot is closed (no set on): try again in 20 s
const RETRY_DROPPED_MS = 3000       // it was sending and stopped: reconnect quickly
const HD = 1920 * 1080
const VIDEO_MODES = [['1920x1080', '30'], ['1280x720', '30'], [null, '30'], [null, null]]

// Keep in 4K (Camera Control → the camera → Keep it in 4K; api/_keep4k.js): the camera is opened at 4K and its
// picture kept here in 4K by the Mac's hardware encoder, in one-minute pieces, while the stream goes out at 1080p
// as always (the live encoder, x264, still only ever does 1080p: larger was more than the Mac could encode live).
// After each set the site lists the sessions waiting for their 4K: the pieces of each set's time are joined as they
// are (each part's real time goes with them, so the auto edit keeps every part in its place), uploaded with the
// session's tags, and that 4K becomes the session. Kept here for 2 days, then deleted.
const K4_MIN_FREE = 20e9            // under 20 GB free on the Mac: no 4K kept (the stream goes on as always)
const K4_KEEP_MS = 48 * 3600e3
const K4_RATE = { hevc_videotoolbox: '25M', h264_videotoolbox: '40M' }
const k4Root = () => path.join(app.getPath('videos'), 'a™ 4K')
const safeName = v => String(v).replace(/[^A-Za-z0-9_-]/g, '_')
const k4DirOf = (venue, slotId) => path.join(k4Root(), safeName(venue), safeName(slotId))
const k4Want = {}       // link id → true: the slot is set to Keep it in 4K (api/cameras.js keep4k)
const k4Modes = {}      // camera name → [size, fps] of its 4K mode, or null (asked once)
let k4Done = {}         // session id → when its 4K went up (or the site was told there's none)

const configFile = () => path.join(app.getPath('userData'), 'this-mac.json')
// A short log for support (keys are never in it): ~/Library/Application Support/a™/this-mac.log
function log(line) {
  try {
    const f = path.join(app.getPath('userData'), 'this-mac.log')
    try { if (fs.statSync(f).size > 512e3) fs.renameSync(f, f + '.1') } catch {}
    fs.appendFileSync(f, new Date().toISOString() + ' ' + line + '\n')
  } catch {}
}
let devices = { video: [], audio: [] }
let links = {}          // id → { venue, slotId, slotName, kind, video, audio, key (sealed) }
let noauto = []         // 'slotId:device': unlinked by hand, so Camera Control doesn't link that camera there again
let macId = ''          // this Mac, to Camera Control on the web (random, made once)
const runs = {}         // id → { proc, state, detail, timer, mode, x264, sentAt }
let notify = () => {}
// Links whose slot the site has confirmed is still in Camera Control: only these open a camera
const confirmed = new Set()
let blocker = null

// ── Storage ──────────────────────────────────────────────────────────────────
function load() {
  let c = {}
  try { c = JSON.parse(fs.readFileSync(configFile(), 'utf8')) } catch {}
  links = c.links || {}; noauto = Array.isArray(c.noauto) ? c.noauto : []
  k4Done = c.k4Done && typeof c.k4Done === 'object' ? c.k4Done : {}
  macId = /^[a-f0-9]{32}$/.test(c.macId || '') ? c.macId : require('crypto').randomBytes(16).toString('hex')
  if (macId !== c.macId) save()
}
function save() {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true })
  fs.writeFileSync(configFile(), JSON.stringify({ macId, links, noauto, k4Done }, null, 2), { mode: 0o600 })
}
const seal = key => safeStorage.encryptString(key).toString('base64')
const open = sealed => { try { return safeStorage.decryptString(Buffer.from(sealed, 'base64')) } catch { return '' } }

// ── Devices ──────────────────────────────────────────────────────────────────
function listDevices() {
  return new Promise(resolve => {
    execFile(FFMPEG, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { timeout: 8000 }, (_err, _out, err) => {
      const out = { video: [], audio: [] }
      let section = null
      for (const line of String(err).split('\n')) {
        if (/AVFoundation video devices/.test(line)) section = 'video'
        else if (/AVFoundation audio devices/.test(line)) section = 'audio'
        else {
          const m = section && line.match(/\]\s\[(\d+)\]\s(.+)$/)
          if (m && !/^Capture screen/.test(m[2])) out[section].push({ index: m[1], name: m[2].trim() })
        }
      }
      resolve(out)
    })
  })
}
const indexOf = (kind, name) => (devices[kind].find(d => d.name === name) || {}).index
// A wireless mic's receiver (DJI Mic and the like) plugged into the Mac: a camera that has a sound takes it
// from the receiver while it's there, and goes back to the sound picked when it's unplugged. A camera set to
// No sound (the default) stays silent
const WIRELESS = /\bDJI\b.*\b(mic|rx)\b|\bmic\s*(mini|[23])\b|wireless|\blark\b|hollyland|saramonic/i
const wirelessMic = () => (devices.audio.find(d => WIRELESS.test(d.name)) || {}).name
const soundOf = link => link.kind === 'audio' ? link.audio : link.audio ? (wirelessMic() || link.audio) : ''

// ── Permissions (asked once by macOS) ────────────────────────────────────────
async function allowed(link) {
  const need = []
  if (link.video) need.push('camera')
  if (soundOf(link)) need.push('microphone')
  for (const m of need) {
    const s = systemPreferences.getMediaAccessStatus(m)
    if (s === 'granted') continue
    if (s === 'not-determined' && await systemPreferences.askForMediaAccess(m)) continue
    return m
  }
  return null
}

// ── Sound: captured by Chromium, not by ffmpeg ───────────────────────────────
// ffmpeg's capture keeps only the newest piece of a USB input's sound: from an Osmo Pocket 4 it lost about
// one piece in fifteen, and the sound came through cut. A hidden page (audio-tap.html) captures the input
// with Chromium instead and its pieces go into ffmpeg through a pipe. Sound sample 0 is the moment ffmpeg
// starts; the picture is stamped with the Mac's clock from there, so the two stay in sync. If the page
// can't open the input, ffmpeg captures the sound itself as before.
const taps = {}         // the page's webContents id → tap
let tapSes = null
function tapSession() {
  if (tapSes) return tapSes
  tapSes = session.fromPartition('la-audio-tap')
  tapSes.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'))
  tapSes.setPermissionCheckHandler((_wc, permission) => permission === 'media')
  ipcMain.on('la-tap', (e, what, a, b) => {
    const tap = taps[e.sender.id]
    if (!tap) return
    if (what === 'pcm') { feed(tap, a); for (const f of tap.followers || []) feed(f, a); return }
    if (what === 'ready') { tap.rate = Number(a) || 48000; tap.label = String(b || ''); if (tap.onReady) tap.onReady() }
    // A capture that failed is never used again: it used to be kept when it failed between two tries (the stream
    // reconnecting), and every later recording reused the dead capture and sent silence for hours
    if (what === 'fail') { log('sound capture: ' + a); if (tap.onFail) tap.onFail(); else loseTap(tap) }
  })
  return tapSes
}
function openTap(name) {
  return new Promise(resolve => {
    const win = new BrowserWindow({ show: false, width: 120, height: 80, skipTaskbar: true,
      webPreferences: { session: tapSession(), preload: path.join(__dirname, 'audio-tap-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } })
    const tap = { win, id: win.webContents.id, rate: 0, out: null, t0: 0, written: 0, drift: 0, lastAt: 0 }
    taps[tap.id] = tap
    const done = ok => { clearTimeout(timer); tap.onReady = tap.onFail = null; if (!ok) closeTap(tap); resolve(ok ? tap : null) }
    const timer = setTimeout(() => { log('sound capture: no sound from ' + name + ' within 8 s'); done(false) }, 8000)
    tap.onReady = () => done(true)
    tap.onFail = () => done(false)
    win.webContents.on('render-process-gone', () => { if (tap.onFail) tap.onFail(); else loseTap(tap) })
    win.loadFile(path.join(__dirname, 'audio-tap.html'), { query: { dev: name } }).catch(() => done(false))
  })
}
// The decks' sound for a camera with "No sound": the camera's recording carries the same music as the set's HQ
// audio, so the multi-camera edit lines every camera up with the decks exactly (the picture is stamped with
// the Mac's clock, the sound as it arrives). Fed from the decks' own capture: the input is opened only once.
function decksTap() {
  for (const [id, l] of Object.entries(links)) {
    const t = l.kind === 'audio' && runs[id] && runs[id].tap
    if (t && t.rate && !t.lost && taps[t.id]) return t
  }
  return null
}
function followTap(leader) {
  const f = { follower: true, leader, name: '', rate: leader.rate, out: null, t0: 0, written: 0, drift: 0, lastAt: 0 }
  ;(leader.followers = leader.followers || []).push(f)
  return f
}
function closeTap(tap) {
  if (!tap) return
  if (tap.follower) { clearInterval(tap.filler); tap.out = null; tap.leader.followers = (tap.leader.followers || []).filter(f => f !== tap); return }
  for (const f of tap.followers || []) { clearInterval(f.filler); f.out = null }
  clearInterval(tap.filler)
  delete taps[tap.id]
  tap.out = null
  try { tap.win.destroy() } catch {}
}
// Between tries: the capture stays open, its pieces go nowhere
function pauseTap(tap) {
  if (!tap) return
  clearInterval(tap.filler)
  tap.out = null
}
// From now on the pieces go into ffmpeg (stdin pipe 4)
// The capture is gone: marked lost (the next start opens it again) and, while it's streaming, the stream starts
// again straight away instead of sending silence until it happens to reconnect
function loseTap(tap) {
  if (!tap || tap.lost) return
  tap.lost = true
  if (tap.onLost) tap.onLost()
}
function startTap(tap, pipe) {
  tap.out = pipe; tap.written = 0; tap.drift = 0; tap.lastAt = Date.now()
  pipe.on('error', () => {})
  // Nothing from the page for a moment (the input unplugged, the page gone): silence keeps the stream going
  tap.filler = setInterval(() => {
    if (!tap.out || Date.now() - tap.lastAt < 300) return
    // No sound from the input for 10 s (unplugged, or the page stopped without saying so): open it again
    if (!tap.follower && Date.now() - tap.lastAt > 10e3 && !tap.lost) { log('sound capture: nothing from ' + (tap.name || 'the input') + ' for 10 s, opening it again'); loseTap(tap) }
    const behind = Math.floor((Date.now() - tap.t0) / 1000 * tap.rate) - tap.written
    if (behind > tap.rate / 10) { tap.out.write(Buffer.alloc(behind * 8)); tap.written += behind }
  }, 100)
}
// The input's clock and the Mac's drift apart slowly (about a second in a few hours): a single sample is
// left out or repeated now and then (never heard) so the sound stays with the picture
function feed(tap, data) {
  if (!tap.out) return
  let buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const frames = buf.length / 8
  const due = (Date.now() - tap.t0) / 1000 * tap.rate
  tap.drift = tap.drift * 0.98 + (tap.written + frames - due) * 0.02
  if (tap.drift > tap.rate * 0.03 && frames > 1) buf = buf.subarray(0, buf.length - 8)
  else if (tap.drift < -tap.rate * 0.03) buf = Buffer.concat([buf, buf.subarray(buf.length - 8)])
  tap.lastAt = Date.now()
  tap.written += buf.length / 8
  tap.out.write(buf)
}

// ── Keep in 4K ───────────────────────────────────────────────────────────────
// The camera's 4K mode, asked once (ffmpeg lists a camera's modes when asked for one it doesn't have): the
// smallest 4K picture landscape (3840×2160 before 4096×2160) at up to 30 fps
function probe4k(name) {
  if (name in k4Modes) return Promise.resolve(k4Modes[name])
  const idx = indexOf('video', name)
  if (idx == null) return Promise.resolve(null)
  return new Promise(resolve => {
    execFile(FFMPEG, ['-hide_banner', '-f', 'avfoundation', '-framerate', '30', '-video_size', '1x1', '-i', idx + ':none', '-frames:v', '1', '-f', 'null', '-'], { timeout: 10000 }, (_e, _o, err) => {
      const text = String(err)
      if (!/Supported modes/i.test(text)) return resolve(null)   // couldn't ask (the camera busy): asked again next time
      const modes = [...text.matchAll(/(\d{3,4})x(\d{3,4})@\[(\d+(?:\.\d+)?)/g)].map(m => ({ w: +m[1], h: +m[2], fps: +m[3] }))
        .filter(m => m.w >= 3840 && m.h >= 2160 && m.w >= m.h && m.fps >= 23 && m.fps <= 31)
        .sort((a, b) => a.w * a.h - b.w * b.h || b.fps - a.fps)
      k4Modes[name] = modes[0] ? [modes[0].w + 'x' + modes[0].h, String(modes[0].fps)] : null
      log(name + (k4Modes[name] ? ' sends 4K: ' + k4Modes[name].join(' @ ') : ' doesn\'t send 4K'))
      resolve(k4Modes[name])
    })
  })
}
function freeBytes(dir) { try { const st = fs.statfsSync(dir); return st.bavail * st.bsize } catch { return 0 } }
// The pieces kept for one camera, oldest first: each named by the second it began, ending when the next one
// began or when it was last written (a stream that stopped)
function k4Segments(dir) {
  let files = []
  try { files = fs.readdirSync(dir).filter(f => /^\d{9,11}\.ts$/.test(f)) } catch {}
  const segs = files.map(f => ({ file: path.join(dir, f), start: Number(f.slice(0, -3)) * 1000 })).sort((a, b) => a.start - b.start)
  segs.forEach((sg, i) => {
    let m = sg.start; try { m = fs.statSync(sg.file).mtimeMs } catch {}
    const next = segs[i + 1]
    sg.end = Math.max(sg.start + 1000, next ? Math.min(next.start, m) : m)
  })
  return segs
}
// How long a piece's picture really is (ffmpeg names a piece when it opens it, which for the first one of a
// stream is before the camera's first frame: its true start is its end less this)
function durationOf(file) {
  return new Promise(resolve => execFile(FFMPEG, ['-hide_banner', '-i', file], { timeout: 15000 }, (_e, _o, err) => {
    const m = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(err))
    resolve(m ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000 : 0)
  }))
}
function ff(args) {
  return new Promise((resolve, reject) => execFile(FFMPEG, ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', ...args], { maxBuffer: 4e6 },
    (e, _o, err) => e ? reject(new Error(String(err || e.message).split('\n').filter(Boolean).slice(-2).join(' | '))) : resolve()))
}
// One set's 4K: its pieces joined as they are (no filler: a reconnect's gap is simply left out), cut to the set's
// time, as an MP4. Returns the file and the real start and length of each part (the stream started, or started
// again after a reconnect), which go up with it so the auto edit puts each part at its real moment
async function k4Cut(dir, segs, job) {
  const work = path.join(dir, '.work'); fs.mkdirSync(work, { recursive: true })
  const out = path.join(work, safeName(job.id) + '.mp4'), list = path.join(work, 'list.txt')
  // How much picture each piece really holds; the first piece after a break (the stream started or reconnected)
  // starts when its picture does
  for (let i = 0; i < segs.length; i++) {
    segs[i].dur = await durationOf(segs[i].file) || (segs[i].end - segs[i].start)
    if (i === 0 || segs[i].start - segs[i - 1].end > 1500) segs[i].start = Math.max(segs[i].start, segs[i].end - segs[i].dur)
  }
  // The parts: pieces that follow on from each other, as long as the picture they hold, clipped to the set's time
  const parts = []
  for (const sg of segs) {
    const last = parts[parts.length - 1]
    if (last && sg.start - last.lastEnd <= 1500) { last.end += sg.dur; last.lastEnd = sg.end }
    else parts.push({ start: sg.start, end: sg.start + sg.dur, lastEnd: sg.end })
  }
  const from = Math.max(job.from, segs[0].start)
  const kept = parts.map(pt => ({ start: Math.max(pt.start, from), end: Math.min(pt.end, job.to) })).filter(pt => pt.end - pt.start > 500)
  try {
    fs.writeFileSync(list, segs.map(sg => "file '" + sg.file.replace(/'/g, "'\\''") + "'").join('\n') + '\n')
    // From the set's start (measured on the first part) for as long as the parts it keeps last
    const length = kept.reduce((n, pt) => n + (pt.end - pt.start), 0)
    await ff(['-f', 'concat', '-safe', '0', '-i', list, '-ss', ((from - segs[0].start) / 1000).toFixed(3), '-t', (length / 1000).toFixed(3),
      '-map', '0', '-c', 'copy', '-movflags', '+faststart', out])
  } finally { fs.rmSync(list, { force: true }) }
  return { file: out, segs: kept.map(pt => ({ start: Math.round(pt.start), dur: Math.round(pt.end - pt.start) / 1000 })) }
}
function putFile(url, file) {
  return new Promise((resolve, reject) => {
    const u = new URL(url), size = fs.statSync(file).size
    const req = require('https').request({ method: 'PUT', hostname: u.hostname, path: u.pathname + u.search, headers: { 'Content-Length': size, 'Content-Type': 'video/mp4' } }, res => {
      res.resume(); res.statusCode < 300 ? resolve() : reject(new Error('the upload was refused (' + res.statusCode + ')'))
    })
    req.setTimeout(10 * 60e3, () => req.destroy(new Error('the upload stalled')))
    req.on('error', reject)
    fs.createReadStream(file).on('error', reject).pipe(req)
  })
}
// Every minute: the sessions waiting for the 4K of a camera kept here, one set at a time (an upload can take hours)
let k4Busy = false
const k4Fails = {}
async function k4Work() {
  if (k4Busy || !getToken) return
  k4Busy = true
  try {
    k4Sweep()
    const token = await getToken()
    if (!token) return
    let dirs = []; try { dirs = fs.readdirSync(k4Root()) } catch { return }
    const venues = [...new Set(Object.values(links).map(l => l.venue))].filter(v => dirs.includes(safeName(v)))
    for (const venue of venues) {
      const api = (init = {}) => session.defaultSession.fetch(SITE + '/api/mac-4k', { ...init, signal: AbortSignal.timeout(20000),
        headers: { Authorization: 'Bearer ' + token, 'X-LA-Venue': venue, 'Content-Type': 'application/json' } })
      const r = await api()
      if (!r.ok) continue
      const { jobs = [] } = await r.json()
      for (const job of jobs) {
        if (Date.now() < job.to + 60e3) continue                                   // the set has only just ended
        if (k4Done[job.id] && Date.now() - k4Done[job.id] < 12 * 3600e3) continue  // sent: the site is making it
        const dir = k4DirOf(venue, job.slot)
        if (!fs.existsSync(dir)) continue                                          // a camera on another Mac
        const post = body => api({ method: 'POST', body: JSON.stringify({ ...body, id: job.id }) })
        const none = async why => { await post({ action: 'none', why }); k4Done[job.id] = Date.now(); save(); log('4K of ' + job.id + ': ' + why + ', its 1080p carries on') }
        const segs = k4Segments(dir).filter(sg => sg.end > job.from - 5e3 && sg.start < job.to + 5e3)
        if (!segs.length) { await none('nothing kept in 4K for that time'); return }
        const need = segs.reduce((n, sg) => { try { return n + fs.statSync(sg.file).size } catch { return n } }, 0)
        if (freeBytes(dir) < need * 1.1 + 2e9) { log('4K of ' + job.id + ': not enough space to join it yet'); continue }
        let file = null
        try {
          const cut = await k4Cut(dir, segs, job)
          file = cut.file
          const up = await post({ action: 'upload', start: cut.segs[0] ? cut.segs[0].start : job.from, segs: cut.segs.slice(0, 100) })
          const d = await up.json().catch(() => ({}))
          if (d.none) { k4Done[job.id] = Date.now(); save(); log('4K of ' + job.id + ': ' + (d.error || 'not wanted')); return }
          if (!up.ok || !d.url) throw new Error(d.error || 'no upload link (' + up.status + ')')
          log('4K of ' + job.id + ': uploading ' + Math.round(fs.statSync(file).size / 1e6) + ' MB')
          await putFile(d.url, file)
          k4Done[job.id] = Date.now(); delete k4Fails[job.id]; save()
          log('4K of ' + job.id + ' uploaded')
        } catch (e) {
          k4Fails[job.id] = (k4Fails[job.id] || 0) + 1
          log('4K of ' + job.id + ' failed (' + k4Fails[job.id] + '): ' + (e.message || e))
          if (k4Fails[job.id] >= 5) await none('it failed 5 times').catch(() => {})
        } finally { if (file) fs.rmSync(file, { force: true }) }
        return
      }
    }
  } catch (e) { log('4K: ' + (e.message || e)) } finally { k4Busy = false }
}
// Pieces older than 2 days, and what's left of an interrupted join, are deleted; so are old notes of sets sent
let k4SweptAt = 0
function k4Sweep() {
  if (Date.now() - k4SweptAt < 3600e3) return
  k4SweptAt = Date.now()
  const walk = d => { try { return fs.readdirSync(d, { withFileTypes: true }) } catch { return [] } }
  for (const v of walk(k4Root())) if (v.isDirectory()) for (const c of walk(path.join(k4Root(), v.name))) if (c.isDirectory()) {
    const dir = path.join(k4Root(), v.name, c.name)
    for (const f of walk(dir)) {
      const p = path.join(dir, f.name)
      try {
        const age = Date.now() - fs.statSync(p).mtimeMs
        if (f.isFile() && /\.ts$/.test(f.name) && age > K4_KEEP_MS) fs.rmSync(p, { force: true })
        if (f.isDirectory() && f.name === '.work' && age > 24 * 3600e3 && !k4Busy) fs.rmSync(p, { recursive: true, force: true })
      } catch {}
    }
  }
  let changed = false
  for (const [id, at] of Object.entries(k4Done)) if (Date.now() - at > 3 * 86400e3) { delete k4Done[id]; changed = true }
  if (changed) save()
}

// ── Streaming ────────────────────────────────────────────────────────────────
function argsFor(link, key, run) {
  const out = ['-rtmp_tcurl', `rtmps://${MUX_HOST}:443/app`, '-f', 'flv', ingest() + key]
  // Gaps when the Mac or the receiver hiccups are filled and drift is stretched out, keeping the sound's
  // own timestamps (so it stays in sync with the picture). A deep input queue so no audio is dropped
  // while the video encoder is busy.
  const audioOut = ['-af', 'aresample=async=1000', '-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-ac', '2']
  const Q = ['-thread_queue_size', '4096']
  const tap = run.tap
  const tapIn = tap ? [...Q, '-f', 'f32le', '-ar', String(tap.rate), '-ac', '2', '-i', 'pipe:4'] : null
  if (link.kind === 'audio') {
    // Decks: the mixer's sound with a still black picture (the platform keeps the sound as the set's HQ audio)
    return ['-hide_banner', '-nostats', '-loglevel', 'error', '-progress', 'pipe:1',
      '-re', ...Q, '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=10',
      ...(tapIn || [...Q, '-f', 'avfoundation', '-i', ':' + indexOf('audio', link.audio)]),
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
      '-b:v', '300k', '-maxrate', '300k', '-bufsize', '600k', '-g', '20', '-keyint_min', '20', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', ...audioOut, ...out]
  }
  const k4 = run.k4
  const [size, fps] = k4 ? [k4.size, k4.fps] : run.picked || VIDEO_MODES[run.mode] || VIDEO_MODES[VIDEO_MODES.length - 1]
  const a = soundOf(link) ? indexOf('audio', soundOf(link)) : null
  // A picture over 1080p is scaled to fit 1920 on its long side before encoding
  const [w, h] = (size || '').split('x').map(Number)
  const fit = w * h > HD ? ['-vf', w >= h ? 'scale=1920:-2' : 'scale=-2:1920'] : []
  // x264 as OBS sends it (Mux hung up on the Mac's hardware encoder after ~15 s): steady bitrate,
  // a keyframe every 2 s, no B-frames
  const videoOut = ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high',
    '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k', '-r', '30', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-pix_fmt', 'yuv420p']
  // What goes out: the stream (1080p), the preview frames and, kept in 4K, the 4K pieces here. One capture split
  // three ways: the 4K by the Mac's hardware encoder, the stream by x264 at 1080p as without 4K
  const outputs = (amap, tsoff) => k4
    ? ['-filter_complex', '[0:v]split=3[k][s0][p0];[s0]scale=1920:-2[s];[p0]fps=12,scale=640:-2[p]',
      '-map', '[s]', '-map', amap, ...videoOut, ...audioOut, ...tsoff, ...out,
      '-map', '[k]', '-map', amap, '-c:v', k4.enc, '-b:v', K4_RATE[k4.enc], '-g', '60', '-realtime', '1', ...audioOut, ...tsoff,
      '-f', 'segment', '-segment_time', '60', '-segment_format', 'mpegts', '-reset_timestamps', '1', '-strftime', '1', path.join(k4.dir, '%s.ts'),
      '-map', '[p]', '-an', '-q:v', '7', '-f', 'mjpeg', 'pipe:3']
    : ['-map', '0:v', '-map', amap, ...fit, ...videoOut, ...audioOut, ...tsoff, ...out, ...previewOut()]
  // The sound from the page: both inputs keep the Mac's clock (-copyts), the picture stamped as it arrives
  // and the sound's first sample at the moment ffmpeg starts, then moved back to zero on the way out
  if ((a != null || (tap && tap.follower)) && tap) return ['-hide_banner', '-nostats', '-loglevel', 'error', '-progress', 'pipe:1', '-y', '-copyts',
    ...Q, '-use_wallclock_as_timestamps', '1', '-f', 'avfoundation', ...(fps ? ['-framerate', fps] : []), ...(size ? ['-video_size', size] : []),
    '-i', indexOf('video', link.video) + ':none',
    '-itsoffset', String(tap.t0 / 1000), ...tapIn,
    ...outputs('1:a', ['-output_ts_offset', String(-tap.t0 / 1000)])]
  return ['-hide_banner', '-nostats', '-loglevel', 'error', '-progress', 'pipe:1', '-y',
    ...Q, '-f', 'avfoundation', ...(fps ? ['-framerate', fps] : []), ...(size ? ['-video_size', size] : []),
    // Picture and sound opened together, so they keep one clock and stay in sync (as two inputs each would
    // start at zero on its own). Mux drops a live stream with no sound, so "No sound" sends silence.
    '-i', indexOf('video', link.video) + ':' + (a == null ? 'none' : a),
    ...(a == null ? [...Q, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] : []),
    // (and what the camera sees, for Camera Control)
    ...outputs(a == null ? '1:a' : '0:a', [])]
}

// ── Preview: the camera's picture in Camera Control, from the app's own capture ──
// A camera can often be used by one app at a time (an iPhone always), so the page can't open it itself.
// While streaming, the stream also writes a small frame twice a second; between sets a light preview does.
const previewOut = () => ['-map', '0:v', '-an', '-vf', 'fps=12,scale=640:-2', '-q:v', '7', '-f', 'mjpeg', 'pipe:3']
// The newest frame of each camera, read from ffmpeg's preview pipe (JPEGs one after another)
const frames = {}
function readFrames(id, stream) {
  let buf = Buffer.alloc(0)
  stream.on('data', d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d
    for (;;) {
      const start = buf.indexOf(Buffer.from([0xff, 0xd8]))
      if (start < 0) { buf = Buffer.alloc(0); return }
      const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2)
      if (end < 0) { if (start > 0) buf = buf.subarray(start); if (buf.length > 4e6) buf = Buffer.alloc(0); return }
      frames[id] = { jpg: buf.subarray(start, end + 2), at: Date.now() }
      buf = buf.subarray(end + 2)
    }
  })
}

// End an ffmpeg and wait until it has really gone: one stuck inside the camera driver ignores SIGINT,
// and a second process opening a camera that is still held can lock up the camera (and the Mac)
function end(proc) {
  return new Promise(resolve => {
    if (!proc || proc.exitCode != null || proc.signalCode != null) return resolve()
    const hard = setTimeout(() => { try { proc.kill('SIGKILL') } catch {} }, 1500)
    const giveUp = setTimeout(resolve, 5000)
    proc.once('exit', () => { clearTimeout(hard); clearTimeout(giveUp); resolve() })
    try { proc.kill('SIGINT') } catch {}
  })
}

function startPreview(id) {
  const link = links[id], run = runs[id]
  if (!link || !run || run.proc || run.preview || run.opening || link.kind === 'audio') return
  if (indexOf('video', link.video) == null || systemPreferences.getMediaAccessStatus('camera') !== 'granted') return
  const [size, fps] = run.picked || VIDEO_MODES[run.mode] || VIDEO_MODES[VIDEO_MODES.length - 1]
  const proc = spawn(FFMPEG, ['-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'avfoundation', ...(fps ? ['-framerate', fps] : []), ...(size ? ['-video_size', size] : []),
    '-i', indexOf('video', link.video) + ':none', ...previewOut()], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] })
  readFrames(id, proc.stdio[3])
  run.preview = proc
  proc.on('exit', () => { if (run.preview === proc) run.preview = null })
}
function stopPreview(run) {
  if (!run || !run.preview) return Promise.resolve()
  const p = run.preview; run.preview = null
  return end(p)
}
function preview(venue, slotId) {
  const f = frames[venue + '/' + slotId]
  return f && Date.now() - f.at < 3000 ? f.jpg : null
}

function setState(id, state, detail = '') {
  const run = runs[id]
  if (!run || (run.state === state && run.detail === detail)) return
  run.state = state; run.detail = detail
  awake(); notify()
}

function later(id, ms) {
  const run = runs[id]
  if (!run) return
  clearTimeout(run.timer)
  run.timer = setTimeout(() => start(id), ms)
  if (ms >= 3000) setTimeout(() => startPreview(id), 400)
}

// One opening at a time per slot: the retry timer, Record now and a device coming back can all call
// start while it waits, and each would otherwise open the same camera in its own ffmpeg
async function start(id) {
  const run = runs[id]
  if (!run || run.proc || run.opening) return
  run.opening = true
  try { await begin(id) } finally { run.opening = false }
}

async function begin(id) {
  const link = links[id], run = runs[id]
  if (!link || !run || run.proc) return
  const missing = (link.video && indexOf('video', link.video) == null) ? link.video
    : (soundOf(link) && indexOf('audio', soundOf(link)) == null) ? soundOf(link) : null
  if (missing) return setState(id, 'missing', missing)
  // Decks audio on the sound a camera on this Mac already sends (a DJI Mic paired to the camera comes in
  // as the camera's sound): opening the one input twice broke up the sound of both, so the camera keeps it
  if (link.kind === 'audio' && Object.entries(links).some(([o, l]) => o !== id && l.kind !== 'audio' && soundOf(l) === link.audio)) {
    setState(id, 'error', link.audio + ' is already the sound of a camera on this Mac. Set that camera\'s sound to No sound: the HQ audio only comes from the decks.')
    return later(id, RETRY_WAITING_MS)
  }
  const blocked = await allowed(link)
  if (blocked) { setState(id, 'blocked', blocked); return later(id, RETRY_WAITING_MS) }
  const key = open(link.key)
  if (!key) return setState(id, 'error', 'Link this slot again')

  setState(id, 'starting')
  await relayReady
  await stopPreview(run)
  if (run.proc || !links[id]) return
  run.sound = soundOf(link)
  if (run.sound && run.sound !== link.audio) log(link.slotName + ' sound from ' + run.sound)
  // The sound through Chromium; after a failure, ffmpeg's own capture for 10 minutes before trying again.
  // The capture stays open between tries (a slot waiting for its set is tried every 20 s: opening the page
  // and the input each time kept the Mac busy); it's opened again only for another input or after a loss.
  if (run.tap && (run.tap.name !== run.sound || run.tap.lost || (run.tap.follower && run.tap.leader !== decksTap()))) { closeTap(run.tap); run.tap = null }
  if (!run.tap && run.sound && !(Date.now() - (run.noTapAt || 0) < 600e3)) {
    run.tap = await openTap(run.sound)
    if (run.tap) run.tap.name = run.sound
    else run.noTapAt = Date.now()
    if (run.proc || !links[id]) return
  }
  if (!run.sound && run.tap && !run.tap.follower) { closeTap(run.tap); run.tap = null }
  if (!run.sound && !run.tap && link.kind !== 'audio') { const d = decksTap(); if (d) run.tap = followTap(d) }
  // Keep in 4K: the camera's 4K mode and room on the Mac for it; without either the stream goes on at 1080p only.
  // The folder is made either way, so after the set this Mac can tell the site it has no 4K (api/mac-4k.js)
  run.k4 = null; run.k4why = ''
  if (link.kind !== 'audio' && k4Want[id]) {
    const dir = k4DirOf(link.venue, link.slotId)
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const mode = run.k4off ? null : await probe4k(link.video)
    if (run.proc || !links[id]) return
    if (run.k4off) run.k4why = run.k4off
    else if (!mode) run.k4why = 'This camera doesn\'t send 4K to the Mac'
    else if (freeBytes(dir) < K4_MIN_FREE) run.k4why = 'Not enough space on the Mac to keep 4K'
    else {
      run.k4 = { size: mode[0], fps: mode[1], enc: run.k4enc || 'hevc_videotoolbox', dir }
    }
    if (run.k4why && run.k4why !== run.k4logged) { run.k4logged = run.k4why; log(link.slotName + ' 4K: ' + run.k4why) }
  }
  run.startedAt = Date.now(); run.sentAt = 0
  if (run.tap) run.tap.t0 = Date.now()
  const proc = spawn(FFMPEG, argsFor(link, key, run), { stdio: ['ignore', 'pipe', 'pipe', link.kind === 'audio' ? 'ignore' : 'pipe', run.tap ? 'pipe' : 'ignore'] })
  if (run.tap) {
    startTap(run.tap, proc.stdio[4])
    if (!run.tap.follower) run.tap.onLost = () => { if (run.proc === proc) {
      // Lost again within a minute of opening: ffmpeg's own capture for 10 minutes instead of trying it over and over
      if (Date.now() - run.startedAt < 60e3) run.noTapAt = Date.now()
      log(link.slotName + ' sound input lost, starting again'); run.switching = true; end(proc)
    } }
  }
  if (link.kind !== 'audio') readFrames(id, proc.stdio[3])
  run.proc = proc
  // The decks just started here: cameras sending silence restart with the decks' sound
  if (link.kind === 'audio' && run.tap) for (const [o, l] of Object.entries(links)) {
    const r = runs[o]
    if (o !== id && l.kind !== 'audio' && !soundOf(l) && r && r.proc && !(r.tap && r.tap.follower)) { log(l.slotName + ' now with the decks sound'); r.switching = true; end(r.proc) }
  }
  let errText = ''
  let lastSize = 0, frames = 0
  proc.stdout.on('data', d => {
    const t = String(d), m = t.match(/total_size=(\d+)/g), f = t.match(/frame=(\d+)/g)
    if (f) frames = Number(f[f.length - 1].split('=')[1])
    const size = m ? Number(m[m.length - 1].split('=')[1]) : lastSize
    if (size > lastSize) { lastSize = size; run.sentAt = Date.now(); setState(id, 'sending') }
  })
  // No picture or sound coming through (camera blocked by macOS, in use elsewhere, or the connection gone
  // quiet): stop instead of hanging, and say what to check
  run.stallCheck = setInterval(() => {
    const quiet = Date.now() - (run.sentAt || run.startedAt)
    if (quiet < (run.sentAt ? 8000 : 15000) || !run.proc) return
    clearInterval(run.stallCheck)
    run.stalled = link.kind === 'audio' || frames === 0 ? 'nodata' : 'quiet'
    proc.kill('SIGKILL')
  }, 2000)
  proc.stderr.on('data', d => {
    errText = (errText + d).slice(-4000).split(key).join('KEY')
    // Mux hung up: ffmpeg can sit on a dead connection, so end it now and reconnect straight away
    if (/Error muxing a packet|av_interleaved_write_frame\(\): (End of file|Broken pipe|Connection reset)/.test(errText) && run.proc === proc) proc.kill('SIGKILL')
  })
  proc.on('exit', code => {
    run.proc = null
    pauseTap(run.tap)
    clearInterval(run.stallCheck)
    const stalled = run.stalled; run.stalled = null
    if (!links[id]) return
    // Its sound changed (a wireless mic plugged in or out): straight back with the new one
    if (run.switching) { run.switching = false; setState(id, 'starting', 'Switching sound'); return later(id, 300) }
    const wasSending = run.state === 'sending'
    const lived = Date.now() - run.startedAt
    log(link.slotName + ' exit ' + code + ' after ' + Math.round(lived / 1000) + 's' + (wasSending ? ' (was sending)' : '') + ': ' + errText.split('\n').filter(Boolean).slice(-3).join(' | '))
    if (stalled === 'nodata') {
      const what = link.kind === 'audio' ? 'Microphone' : 'Camera'
      setState(id, 'error', 'No ' + (link.kind === 'audio' ? 'sound' : 'picture') + ' from ' + (link.kind === 'audio' ? link.audio : link.video) + '. In System Settings → Privacy & Security → ' + what + ', turn a™ off and on again, then reopen a™.')
      return later(id, 60e3)
    }
    // Keep in 4K didn't start on this Mac: H.265, then H.264, then the stream without 4K (always 1080p as before)
    if (run.k4 && !wasSending && /videotoolbox|Error (while opening|initializing) (encoder|output stream)|Could not open encoder|segment/i.test(errText)) {
      if (run.k4.enc === 'hevc_videotoolbox') { run.k4enc = 'h264_videotoolbox'; log(link.slotName + ' 4K: the H.265 encoder failed, trying H.264') }
      else { run.k4off = 'The Mac couldn\'t encode the 4K'; log(link.slotName + ' 4K: ' + run.k4off) }
      return later(id, 500)
    }
    if (run.k4 && /Supported modes|not supported by the device|Selected (video size|framerate)/i.test(errText)) {
      run.k4off = 'This camera doesn\'t send 4K to the Mac'; k4Modes[link.video] = null; log(link.slotName + ' 4K: ' + run.k4off)
      return later(id, 500)
    }
    // The camera said which modes it has: the largest picture up to 1080p (either way up), then up to 30 fps.
    // Larger (an Osmo Pocket 4 offers 1728x3072) was more than the Mac could encode live: frames and sound
    // broke up. With nothing that small, the smallest one, scaled down to 1080p before encoding.
    if (!run.picked && /Supported modes|not supported by the device/i.test(errText)) {
      const modes = [...errText.matchAll(/(\d{3,4})x(\d{3,4})@\[(\d+(?:\.\d+)?)/g)].map(m => ({ w: +m[1], h: +m[2], fps: +m[3] }))
        .filter(m => m.fps >= 10 && m.fps <= 31)
      // Landscape first: a portrait mode of the same size (the Pocket's 1080x1920) sends the picture inside black
      // bars, and the set, its thumbnails and its vertical clips all came out letterboxed
      const wide = (a, b) => (b.w >= b.h) - (a.w >= a.h)
      const fits = modes.filter(m => m.w * m.h <= HD).sort((a, b) => wide(a, b) || b.w * b.h - a.w * a.h || b.fps - a.fps)
      const best = fits[0] || modes.sort((a, b) => wide(a, b) || a.w * a.h - b.w * b.h || b.fps - a.fps)[0]
      if (best) { run.picked = [best.w + 'x' + best.h, String(best.fps)]; log(link.slotName + ' using ' + run.picked.join(' @ ')); return later(id, 500) }
    }
    // It connected and dropped within a minute: every short connection leaves a broken recording in Cloud
    // Storage, so wait longer each time (30 s, 1, 2, 4… up to 10 min) and say which device keeps stopping
    if (wasSending && lived < 60e3 && (run.quick || 0) < 3) {
      run.quick = (run.quick || 0) + 1
      setState(id, 'starting', 'Reconnecting')
      return later(id, 1000)
    }
    if (wasSending && lived < 60e3) {
      run.fails = (run.fails || 0) + 1
      const wait = Math.min(600e3, 30e3 * 2 ** (run.fails - 1))
      setState(id, 'error', (link.kind === 'audio' ? link.audio : link.video) + ' keeps stopping. Trying again in ' + (wait >= 60e3 ? Math.round(wait / 60e3) + ' min' : Math.round(wait / 1e3) + ' s'))
      return later(id, wait)
    }
    if (wasSending) { run.fails = 0; run.quick = 0 }
    if (/videotoolbox/i.test(errText) && !run.x264) { run.x264 = true; return later(id, 500) }
    if (/(video size|framerate|pixel format).*not supported|Selected (video size|framerate)/i.test(errText) && run.mode < VIDEO_MODES.length - 1) { run.mode++; return later(id, 500) }
    if (wasSending) { setState(id, 'starting', 'Reconnecting'); return later(id, RETRY_DROPPED_MS) }
    // Mux refusing the stream (no set on, so the slot is closed) names the ingest address; anything else is the device
    if (!errText || /global-live\.mux\.com|rtmp:\/\/127\.0\.0\.1/.test(errText) && /Input\/output error|Connection refused|Broken pipe|Server returned|Operation timed out|End of file|Connection reset/i.test(errText)) {
      setState(id, 'waiting'); return later(id, RETRY_WAITING_MS)
    }
    console.error('[this-mac]', link.slotName, errText.split('\n').filter(Boolean).slice(-2).join(' | '))
    setState(id, 'error', 'Could not open ' + (link.kind === 'audio' ? link.audio : link.video) + '. Unplug it and plug it in again.')
    later(id, RETRY_WAITING_MS)
  })
}

function stop(id) {
  const run = runs[id]
  if (!run) return
  clearTimeout(run.timer)
  if (run.proc) { run.proc.removeAllListeners('exit'); end(run.proc) }
  if (run.preview) end(run.preview)
  clearInterval(run.stallCheck)
  closeTap(run.tap)
  delete runs[id]
}

// Keep the Mac from sleeping the app while something is linked, and open the app at login
function awake() {
  const any = Object.keys(links).length > 0
  if (any && blocker == null) blocker = powerSaveBlocker.start('prevent-app-suspension')
  if (!any && blocker != null) { powerSaveBlocker.stop(blocker); blocker = null }
  if (app.isPackaged && app.getLoginItemSettings().openAtLogin !== any) app.setLoginItemSettings({ openAtLogin: any })
}

function sync() {
  for (const id of Object.keys(runs)) if (!links[id]) stop(id)
  for (const id of Object.keys(links)) {
    if (runs[id] || !confirmed.has(id)) continue
    runs[id] = { id, proc: null, preview: null, state: 'starting', detail: '', timer: null, mode: 0, x264: false }
    start(id)
  }
  awake()
}

// Ask the site (signed in as this Mac's user) which camera slots still exist. A link to a slot that was
// removed is forgotten, so the app never opens a camera (an iPhone switches to webcam mode) for nothing.
// Until the site has answered, nothing is opened.
// The site signs requests with the session token it keeps in the window (no cookies), read through getToken.
async function checkSite() {
  try {
    const token = getToken ? await getToken() : ''
    if (!token) return   // not signed in yet (or the window is on the offline screen)
    const r = await session.defaultSession.fetch('https://local-assets.com/api/cameras', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) })
    if (!r.ok) return
    const d = await r.json()
    const ids = new Set(), venues = new Set()
    if (d.admin) for (const v of d.venues || []) { if (v.error) continue; venues.add(v.slug); for (const c of v.cameras || []) ids.add(v.slug + '/' + c.id) }
    else if (d.venue) { venues.add(d.venue); for (const c of d.cameras || []) ids.add(d.venue + '/' + c.id) }
    else return
    // Keep it in 4K, per camera (Camera Control): a change restarts that camera's stream with or without it
    const want = new Set()
    for (const v of d.admin ? (d.venues || []) : [{ slug: d.venue, cameras: d.cameras }]) for (const c of v.cameras || []) if (c.keep4k) want.add(v.slug + '/' + c.id)
    for (const id of Object.keys(links)) {
      const w = want.has(id)
      if (w === !!k4Want[id]) continue
      if (w) k4Want[id] = true; else delete k4Want[id]
      const r = runs[id]
      if (r) { r.k4off = null; r.k4enc = null; if (r.proc && links[id].kind !== 'audio') { log(links[id].slotName + (w ? ' kept in 4K from now' : ' no longer kept in 4K')); r.switching = true; end(r.proc) } }
    }
    let removed = false
    for (const [id, l] of Object.entries(links)) {
      if (ids.has(id)) confirmed.add(id)
      else if (venues.has(l.venue)) { log(l.slotName + ' is no longer in Camera Control: unlinked'); stop(id); confirmed.delete(id); delete links[id]; removed = true }
    }
    if (removed) { save(); awake(); notify() }
    sync()
  } catch {}
}

// ── Public API (used by main.js) ─────────────────────────────────────────────
async function poll() {
  const next = await listDevices()
  const changed = JSON.stringify(next) !== JSON.stringify(devices)
  devices = next
  if (changed) {
    for (const id of Object.keys(runs)) {
      const l = links[id], r = runs[id]
      const gone = (l.video && indexOf('video', l.video) == null) || (soundOf(l) && indexOf('audio', soundOf(l)) == null)
      if (gone) { if (r.proc) end(r.proc); stopPreview(r); closeTap(r.tap); r.tap = null } else if (!gone && r.state === 'missing') { r.state = 'starting'; start(id) }
      else if (r.proc && l.kind !== 'audio' && r.sound !== soundOf(l)) { log(l.slotName + ' sound now ' + (soundOf(l) || 'none')); r.switching = true; end(r.proc) }
    }
    notify()
  }
}

// The live picture on the website: the newest preview frame of each linked camera, every 3 seconds
const sentAt = {}
async function sendFrames() {
  for (const [id, l] of Object.entries(links)) {
    if (l.kind !== 'camera' || !l.frameCam) continue
    const f = frames[id]
    if (!f || f.at <= (sentAt[id] || 0) || Date.now() - f.at > 3000) continue
    sentAt[id] = f.at
    try {
      const r = await net.fetch('https://local-assets.com/api/camera-frame', { method: 'POST',
        headers: { 'Content-Type': 'image/jpeg', 'X-LA-Cam': l.frameCam, 'X-LA-Pass': open(l.framePass) }, body: f.jpg })
      if (r.status === 404) { delete l.frameCam; save() }   // the camera was removed from Camera Control
    } catch {}
  }
}

let getToken = null
function init(onChange, tokenOf) {
  notify = () => { onChange(); reportNow() }
  getToken = tokenOf
  // Camera processes left by an earlier copy of the app (an update, a crash, a copy run from Downloads or
  // the disk image) would hold the cameras: any a™ ffmpeg, wherever that copy lives
  try { require('child_process').execFileSync('/usr/bin/pkill', ['-f', FFMPEG], { stdio: 'ignore' }) } catch {}
  try { require('child_process').execFileSync('/usr/bin/pkill', ['-f', 'a™.app/Contents/Resources/ffmpeg'], { stdio: 'ignore' }) } catch {}
  // If a™ itself ends without stopping them (a crash, a force quit, an update), a small watcher ends its
  // camera processes a few seconds later, so none keeps a camera open in the background
  try {
    const w = spawn('/bin/sh', ['-c', `while kill -0 ${process.pid} 2>/dev/null; do sleep 3; done; /usr/bin/pkill -f "$0"; exec /usr/bin/pkill -f 'a™.app/Contents/Resources/ffmpeg'`, FFMPEG],
      { detached: true, stdio: 'ignore' })
    w.unref()
  } catch {}
  load()
  poll().then(checkSite)
  setInterval(() => checkSite(), 60e3)
  // Each look opens AVFoundation in its own ffmpeg; never let them overlap (one can take 8 s while a
  // camera is being plugged in)
  let polling = false, lastPoll = Date.now()
  setInterval(() => {
    if (polling || Date.now() - lastPoll < (Object.keys(links).length ? POLL_MS : POLL_IDLE_MS)) return
    polling = true
    poll().catch(() => {}).then(() => { polling = false; lastPoll = Date.now() })
  }, 5000)
  setInterval(() => sendFrames().catch(() => {}), 1000)
  setInterval(() => k4Work(), 60e3)
  // Camera Control on the web: every 30 s, every 4 s while someone has it open, and soon after any change
  setInterval(() => { if (Date.now() - lastReport > (reportFast ? 4000 : 30000)) report() }, 2000)
}

// ── Camera Control on the web (api/mac-state.js) ─────────────────────────────
// This Mac's devices and links go to the site, so they can be seen and changed from any computer or phone;
// a change made there comes back with the answer and is applied here like one made in the app.
let lastReport = 0, reportFast = false, reporting = false, reportSoon = null
const SITE = 'https://local-assets.com'
function macName() {
  try { return require('child_process').execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim() } catch {}
  return require('os').hostname().replace(/\.local$/, '')
}
let _name = ''
async function report() {
  if (reporting) return
  reporting = true; lastReport = Date.now()
  try {
    const token = getToken ? await getToken() : ''
    if (!token) return
    if (!_name) _name = macName()
    const st = state('')
    const r = await session.defaultSession.fetch(SITE + '/api/mac-state', { method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ report: { mac: macId, name: _name, version: app.getVersion(), devices: st.devices, links: st.links } }) })
    if (!r.ok) return
    const d = await r.json()
    reportFast = !!d.fast
    for (const c of d.cmds || []) await applyCmd(c, token).catch(e => log('Change from Camera Control failed: ' + (e.message || e)))
  } catch {} finally { reporting = false }
}
function reportNow() { clearTimeout(reportSoon); reportSoon = setTimeout(() => report(), 800) }
async function applyCmd(c, token) {
  if (!c || !c.venue || !c.slotId) return
  const s = v => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, '').slice(0, 120)
  if (c.type === 'unlink') { log('Unlinked from Camera Control on the web'); unlink(s(c.venue), s(c.slotId), true); return }
  if (c.type !== 'link') return
  // The slot's stream key, asked for here: it never waits on the site
  const r = await session.defaultSession.fetch(SITE + '/api/cameras', { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-LA-Venue': s(c.venue) },
    body: JSON.stringify({ action: 'connection', id: s(c.slotId) }) })
  const conn = await r.json()
  if (!r.ok || !/^[A-Za-z0-9-]{10,120}$/.test(conn.streamKey || '')) throw new Error(conn.error || 'no stream key')
  const kind = c.kind === 'audio' ? 'audio' : 'camera'
  log((c.slotName || 'A slot') + ' linked from Camera Control on the web')
  link({ venue: s(c.venue), slotId: s(c.slotId), slotName: s(c.slotName).slice(0, 60), kind, video: s(c.video), audio: s(c.audio), key: conn.streamKey, frame: conn.frame })
}

function state(venue) {
  const out = {}
  for (const [id, l] of Object.entries(links)) {
    if (venue && l.venue !== venue) continue
    const r = runs[id] || {}
    out[l.slotId] = { video: l.video || '', audio: l.audio || '', sound: soundOf(l) || '', kind: l.kind, state: r.state || 'starting', detail: r.detail || (confirmed.has(id) ? '' : 'Checking Camera Control'), frame: !!l.frameCam,
      // Keep in 4K: 'on' while the 4K is being kept, else why not
      k4: !k4Want[id] ? '' : r.k4 ? 'on' : r.k4why || '' }
  }
  return { mac: macId, noauto, devices: { video: devices.video.map(d => d.name), audio: devices.audio.map(d => d.name) }, links: out }
}

function link({ venue, slotId, slotName, kind, video, audio, key, frame }) {
  const id = venue + '/' + slotId
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This Mac can\'t keep the stream key safely')
  stop(id)
  links[id] = { venue, slotId, slotName, kind, video: kind === 'audio' ? '' : video, audio, key: seal(key),
    ...(frame && frame.cam && frame.pass ? { frameCam: frame.cam, framePass: seal(frame.pass) } : {}) }
  noauto = noauto.filter(n => !n.startsWith(slotId + ':'))
  confirmed.add(id)   // linked from Camera Control just now
  save(); sync(); notify()
}

function unlink(venue, slotId, decline) {
  const id = venue + '/' + slotId
  // Unlinked by hand: the camera isn't linked to this slot again by itself
  if (decline && links[id] && links[id].video) { const n = slotId + ':' + links[id].video; if (!noauto.includes(n)) noauto = [...noauto, n].slice(-50) }
  stop(id)
  confirmed.delete(id)
  delete links[id]
  save(); awake(); notify()
}

// Record now: whatever is waiting connects straight away instead of at its next retry
function kick() {
  for (const [id, run] of Object.entries(runs)) if (!run.proc && run.state !== 'missing') { clearTimeout(run.timer); run.timer = null; start(id) }
}

function stopAll() { for (const id of Object.keys(runs)) stop(id) }

module.exports = { init, state, link, unlink, kick, stopAll, preview, FFMPEG }
