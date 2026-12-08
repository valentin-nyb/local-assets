import './_report.js';   // errors go to Rollbar
import { videoQuality } from './_video-quality.js';
import { pausedBy, sendPaused } from './_suspend.js';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { waitUntil } from '@vercel/functions';
import { bput as put, bdel as delBlob, readUrl } from './_brandstore.js';
import sharp from 'sharp';
import { redisClient } from './_redis.js';
import { getWebSessionAuth } from './_venues.js';
import { resolveWatermark } from './_watermark.js';
import { isFreePlan } from './_billing.js';
import { renderWatermarkPng, renderWatermarkParts, animatedLogo, VERTICAL, HORIZONTAL } from './_watermark-render.js';
import { spawn } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import { muxUrl, playbackPolicy } from './_signing.js';
import { queueMacRender, longFormSound, claimMacRender, reportMacRender, macRenders, MAC_RENDERS } from './_verticals.js';
import { platformAdmins, getVenuesConfig } from './_venues.js';
import { run, signJob, verifyJob, venueAuth as venueAuthFor, muxReq, SUB, socialInfo, tagFor, clipTimes, listAllAssets, sessionClips, videoSize, finishVerticals, originalsKey, isUploadedClip, clipOwner, artistMasters } from './_verticals.js';

// Puts the Brand Kit watermark on a session's vertical clips, and takes it off again.
// The vertical originals are cut once from the full recording (api/_verticals.js). Applying makes a
// watermarked copy of each original, shown in its place while the original is kept hidden
// ("… // SOCIALRAW // NN"). Removing deletes the copies and shows the originals again. Nothing is re-cut here.
//   POST { action: 'apply', artist, date, clipIds: [...] }
//   POST { action: 'remove', artist, date }
//   POST { action: 'sweep' }   finishes pending work and reports which clips are watermarked or not vertical yet

const del = (auth, id) => muxReq(auth, `/video/v1/assets/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(e => { if (e.status !== 404) throw e; });
const setTag = (auth, id, passthrough) => muxReq(auth, `/video/v1/assets/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ passthrough }) });

export const config = { maxDuration: 300 };
const animKey = slug => `wm_anim:${slug}`;   // hash clip id → time: clips being drawn with a moving (GIF) logo
const swapsKey = slug => `wm_swaps:${slug}`;   // hash newId → JSON { old: clip it replaces }
const markedKey = slug => `wm_marked:${slug}`;   // set of the watermarked copies this app made
// Copies made by the earlier version were listed in wm_raw (watermarked clip → its original)
const markedSet = async (redis, slug) => new Set([...await redis.sMembers(markedKey(slug)), ...await redis.hKeys(`wm_raw:${slug}`)]);
const parseSwap = v => { try { const o = JSON.parse(v); if (o && o.old) return o; } catch {} return { old: v }; };
// Clean = cut straight from a recording (or uploaded), not copied from another clip
function cleanCheck(assets, marked = new Set()) {
  const byId = new Map(assets.map(a => [a.id, a]));
  return a => {
    if (marked.has(a.id)) return false;
    const src = a.source_asset_id;
    if (!src) return true;
    const s = byId.get(src);
    if (!s) return false;   // its source is gone: only clips are ever deleted, so it was copied from a clip
    return !SUB.test(String(s.passthrough || '').trim()) && !/ \/\/ SOCIAL/i.test(String(s.passthrough || ''));
  };
}

// Takes the watermark off a session: every clip back to a clean one, missing clips cut again
async function removeWatermark(redis, slug, auth, artist, date, only = null) {
  const assets = await listAllAssets(auth);
  const isClean = cleanCheck(assets, await markedSet(redis, slug));
  const originals = new Set(await redis.sMembers(originalsKey(slug)));
  const vertical = a => { const [w, h] = videoSize(a); return h > w; };
  const { master, shown, hidden } = sessionClips(assets, artist, date);
  if (!master) return { restored: 0, recreated: 0, error: 'The full recording of this session is not in Cloud Storage, so the clean clips cannot be made again.' };
  const pendingOld = new Set(Object.values(await redis.hGetAll(swapsKey(slug))).map(v => parseSwap(v).old));
  let restored = 0, recreated = 0, missing = 0;
  const numbers = new Set([...clipTimes(Number(master.duration)).map(t => t.n), ...shown.keys()]);
  for (const n of [...numbers].sort((a, b) => a - b)) {
    const cur = shown.get(n);
    if (only && (!cur || !only.has(cur.id))) continue;   // just the clips chosen
    if (cur && (isClean(cur) || pendingOld.has(cur.id))) continue;
    const spare = hidden.get(n) || [];
    // The kept vertical original (cut once from the full recording)
    const clean = spare.find(a => isClean(a) && a.status === 'ready' && vertical(a));
    if (clean) {
      await setTag(auth, clean.id, tagFor(artist, n));
      restored++;
    } else {
      // No original kept for this clip: it comes from the vertical originals cut (never re-cut here)
      missing++;
      continue;
    }
    // The watermarked clip and any other leftover versions of this clip go
    if (cur) { await del(auth, cur.id); await redis.sRem(markedKey(slug), cur.id); }
    for (const a of spare) if (a !== clean && !originals.has(a.id)) { await del(auth, a.id); await redis.sRem(markedKey(slug), a.id); }
  }
  return { restored, recreated, missing };
}

// A moving (GIF) logo: Mux overlays only take still images, so the clip is drawn again with ffmpeg,
// the GIF looping in the logo's place over the clean clip, the text as a still layer. One clip per call.
async function animateClip(job) {
  const redis = redisClient();
  await redis.connect();
  const out = path.join(os.tmpdir(), `wm-${job.oldId}-${Date.now()}.mp4`);
  const auth = venueAuthFor(job.slug);
  try {
    const a = job.at;
    // Drawn at 1080 × 1920 at most (what Instagram, TikTok and Shorts show): a 4K clip took over the
    // function's 5 minutes, at a quarter of the work it fits easily
    const k = Math.min(1, 1080 / Math.min(job.vw, job.vh));
    const vw = Math.round(job.vw * k / 2) * 2, vh = Math.round(job.vh * k / 2) * 2;
    const filter = `[0:v]scale=${vw}:${vh}:flags=bicubic[s];[1:v]scale=${vw}:${vh}[b];[2:v]scale=${Math.round(a.w * vw / a.W / 2) * 2}:${Math.round(a.h * vw / a.W / 2) * 2}:flags=lanczos,format=rgba,colorchannelmixer=aa=${a.opacity}[g];` +
      `[s][b]overlay=0:0[v1];[v1][g]overlay=${Math.round(a.left * vw / a.W)}:${Math.round(a.top * vw / a.W)}:shortest=1,format=yuv420p[v]`;
    const t0 = Date.now();
    // Capped at the clip's length (the GIF loops forever) and stopped before the function's 5-minute limit
    const gifUrl = await readUrl(job.gif, 3600);   // the moving logo (a Brand Kit file): a signed link
    const enc = (src) => new Promise((resolve, reject) => {
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-i', job.base, '-ignore_loop', '0', '-i', gifUrl,
        '-filter_complex', filter, '-map', '[v]', '-map', '0:a:0?', ...(job.dur ? ['-t', String(job.dur)] : []),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p', '-threads', '0', '-c:a', 'copy', '-movflags', '+faststart', out];
      const ff = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      ff.stderr.on('data', d => { err = (err + d).slice(-1500); });
      const kill = setTimeout(() => { ff.kill('SIGKILL'); reject(new Error('took over 4.5 minutes')); }, Math.max(30e3, 270e3 - (Date.now() - t0)));
      ff.on('error', e => { clearTimeout(kill); reject(e); });
      ff.on('close', code => { clearTimeout(kill); code === 0 ? resolve() : reject(new Error('ffmpeg: ' + err.trim().split('\n').pop())); });
    });
    const size = () => (fs.existsSync(out) ? fs.statSync(out).size : 0);
    // Only a file ffmpeg finished is used: one stopped part-way is a broken MP4 that Cloud Storage can't read
    let done = await enc(await muxUrl(redis, auth, `https://stream.mux.com/${job.pid}/highest.mp4`)).then(() => true, e => { console.error('[watermark-gif] mp4', job.n, e.message); fs.rmSync(out, { force: true }); return false; });
    console.log('[watermark-gif] rendered', job.slug, job.n, Math.round((Date.now() - t0) / 1000) + 's', Math.round(size() / 1024) + ' KB');
    if (!done && Date.now() - t0 < 120e3) done = await enc(await muxUrl(redis, auth, `https://stream.mux.com/${job.pid}.m3u8?rendition_order=desc`)).then(() => true, e => { console.error('[watermark-gif] hls', job.n, e.message); fs.rmSync(out, { force: true }); return false; });
    if (!done || size() < 100 * 1024) throw new Error('The clip could not be drawn in time');
    const blob = await put(`watermarks/${job.slug}/gif-${crypto.randomBytes(6).toString('hex')}.mp4`, fs.readFileSync(out), { access: 'public', contentType: 'video/mp4', addRandomSuffix: false, multipart: size() > 50 * 1024 * 1024 });
    const copy = await muxReq(auth, '/video/v1/assets', {
      method: 'POST',
      body: JSON.stringify({ input: [{ url: blob.url }], playback_policy: playbackPolicy(), video_quality: await videoQuality(job.slug), passthrough: tagFor(job.artist, job.n),
        ...(job.masterId ? { meta: { external_id: job.masterId } } : {}), static_renditions: [{ resolution: 'highest' }] }),
    });
    await redis.hSet(swapsKey(job.slug), copy.id, JSON.stringify({ old: job.oldId, n: job.n }));
    await redis.sAdd(markedKey(job.slug), copy.id);
    console.log('[watermark-gif]', job.slug, job.artist, job.n, Math.round(size() / 1024) + ' KB');
  } catch (e) {
    console.error('[watermark-gif] failed', job.slug, job.n, e.message);
  } finally {
    await redis.hDel(animKey(job.slug), job.oldId).catch(() => {});
    fs.rm(out, { force: true }, () => {});
    await redis.quit().catch(() => {});
  }
}

// The decks: OBS (and most streaming apps) always send a picture with the sound, so Mux saves a video.
// The sound alone is copied out (no re-encoding) and saved as an audio-only recording with an M4A file;
// the video version is deleted once that copy is ready (api/mux-webhook.js).
async function hlsToFile(playlist, file) {
  const text = await (await fetch(playlist, { signal: AbortSignal.timeout(15000) })).text();
  const lines = text.split(/\r?\n/), abs = u => new URL(u, playlist).href;
  const map = (/^#EXT-X-MAP:.*URI="([^"]+)"/m.exec(text) || [])[1];
  const urls = [...(map ? [abs(map)] : []), ...lines.filter(l => l && !l.startsWith('#')).map(abs)];
  if (urls.length < 2) throw new Error('no segments');
  const parts = new Array(urls.length);
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      for (let t = 1; ; t++) {
        try { const r = await fetch(urls[i], { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error('segment ' + r.status); parts[i] = Buffer.from(await r.arrayBuffer()); break; }
        catch (e) { if (t >= 3) throw e; }
      }
    }
  };
  await Promise.all(Array.from({ length: 12 }, worker));
  fs.writeFileSync(file, Buffer.concat(parts));
}

async function audioOnly(job) {
  const redis = redisClient();
  await redis.connect();
  const out = path.join(os.tmpdir(), `aud-${job.assetId}-${Date.now()}.m4a`);
  try {
    const auth = venueAuthFor(job.slug);
    const t0 = Date.now();
    const grab = src => new Promise((resolve, reject) => {
      const ff = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vn', '-map', '0:a:0', '-c:a', 'copy', '-movflags', '+faststart', out], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; ff.stderr.on('data', d => { err = (err + d).slice(-800); });
      const kill = setTimeout(() => { ff.kill('SIGKILL'); reject(new Error('took too long')); }, 270e3);
      ff.on('close', code => { clearTimeout(kill); code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop())); });
    });
    const size = () => (fs.existsSync(out) ? fs.statSync(out).size : 0);
    await grab(await muxUrl(redis, auth, `https://stream.mux.com/${job.pid}/audio.m4a`)).catch(() => {});
    // Only the sound's own playlist: reading the whole stream also downloads every picture segment, and a long set
    // (81 minutes) went past the time limit ("took too long")
    if (size() < 20 * 1024) {
      const master = await muxUrl(redis, auth, `https://stream.mux.com/${job.pid}.m3u8`);
      let src = master;
      try {
        const text = await (await fetch(master, { signal: AbortSignal.timeout(15000) })).text();
        const m = /^#EXT-X-MEDIA:.*TYPE=AUDIO.*URI="([^"]+)"/m.exec(text);
        if (m) src = new URL(m[1], master).href;
      } catch {}
      // The sound's segments fetched 12 at a time and joined (one by one an 81-minute set took about 400 s)
      if (src !== master) await hlsToFile(src, out + '.part.mp4').then(() => grab(out + '.part.mp4'), e => console.error('[decks-audio] segments', e.message)).finally(() => fs.rm(out + '.part.mp4', { force: true }, () => {}));
      if (size() < 20 * 1024) await grab(src);
    }
    if (size() < 20 * 1024) throw new Error('no sound found in the recording');
    const blob = await put(`watermarks/${job.slug}/decks-${crypto.randomBytes(6).toString('hex')}.m4a`, fs.readFileSync(out), { access: 'public', contentType: 'audio/mp4', addRandomSuffix: false, multipart: size() > 50 * 1024 * 1024 });
    const copy = await muxReq(auth, '/video/v1/assets', { method: 'POST', body: JSON.stringify({ input: [{ url: blob.url }], playback_policy: playbackPolicy(), video_quality: await videoQuality(job.slug), passthrough: job.passthrough, static_renditions: [{ resolution: 'audio-only' }] }) });
    await redis.set(`aud_swap:${copy.id}`, JSON.stringify({ old: job.assetId, blob: blob.url }), { EX: 7 * 86400 });
    console.log('[decks-audio] audio-only copy', job.slug, job.assetId, '→', copy.id, Math.round(size() / 1024) + ' KB', Math.round((Date.now() - t0) / 1000) + 's');
  } catch (e) {
    console.error('[decks-audio] failed', job.slug, job.assetId, e.message);
  } finally {
    fs.rm(out, { force: true }, () => {});
    await redis.quit().catch(() => {});
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  // One clip's moving-logo render, started by "apply" (signed by the server, not a signed-in user)
  {
    const b = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
    if (b.action === 'audioOnly') {
      const job = verifyJob(b.job);
      if (!job || job.kind !== 'audio-only') return res.status(401).json({ error: 'Invalid job' });
      waitUntil(audioOnly(job));
      return res.status(202).json({ ok: true });
    }
    if (b.action === 'animate') {
      const job = verifyJob(b.job);
      if (!job || job.kind !== 'wm-gif') return res.status(401).json({ error: 'Invalid job' });
      waitUntil(animateClip(job));
      return res.status(202).json({ ok: true });
    }
  }
  const session = getWebSessionAuth(req);
  if (!session?.email) return res.status(401).json({ error: 'Not authenticated' });
  if (!session.venueSlug || !session.muxAuth) return res.status(403).json({ error: 'No Cloud Storage for this account' });
  const slug = session.venueSlug, auth = session.muxAuth;
  const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  // Long forms rendered on a Mac (a™): the app asks for the next job and reports on it; the dashboard lists them.
  // A Mac takes jobs of the accounts its user may open (local / assets: every account).
  if (body.action === 'macNext' || body.action === 'macReport' || body.action === 'macList') {
    if (session.member) return res.status(403).json({ error: 'Only the account can do this' });
    const slugs = platformAdmins().includes(session.email) ? Object.keys(getVenuesConfig()) : [slug];
    const redis = redisClient();
    await redis.connect();
    try {
      if (body.action === 'macList') return res.status(200).json({ jobs: await macRenders(redis, slugs) });
      if (body.action === 'macNext') return res.status(200).json({ job: await claimMacRender(redis, slugs, body.device) });
      const ok = await reportMacRender(redis, slugs, body.id, { progress: body.progress, stage: body.stage, done: !!body.done, failed: body.failed || null });
      return res.status(ok ? 200 : 404).json({ ok });
    } finally { await redis.quit().catch(() => {}); }
  }
  // An artist with access only watches and downloads (the account cuts and watermarks)
  if (session.member && body.action !== 'sweep' && body.action !== 'exportGif' && body.action !== 'prepareAnimation') return res.status(403).json({ error: 'Only the account can do this' });
  if (body.action === 'apply' || body.action === 'applyMaster') { const _p = await pausedBy(slug, body.artist ? `artist:${String(body.artist).toUpperCase()}` : null); if (_p) return sendPaused(res, _p); }

  // Brand Kit → Animations, after an upload: a moving logo to use as the watermark. A GIF is kept as it is
  // (it must move); a video with a transparent background (ProRes 4444 .mov, WebM with alpha) becomes a
  // looping GIF in its place, the form the clip renderer draws. A video with no transparency is refused.
  if (body.action === 'prepareAnimation') {
    const url = String(body.url || '');
    let pathname = '';
    try { const u = new URL(url); if (/\.public\.blob\.vercel-storage\.com$/i.test(u.hostname)) pathname = decodeURIComponent(u.pathname.slice(1)); } catch {}
    const parts = pathname.startsWith(`brand/${slug}/`) ? pathname.slice(`brand/${slug}/`.length).split('/') : [];
    if (parts.length < 3 || parts[1] !== 'animations') return res.status(400).json({ error: 'Not one of your animations' });
    if (session.member && parts[0] !== session.member.owner) return res.status(403).json({ error: 'Only your own animations' });
    if (/\.gif$/i.test(pathname)) {
      const m = await fetch(await readUrl(url)).then(r => r.arrayBuffer()).then(b => sharp(Buffer.from(b), { animated: true }).metadata()).catch(() => null);
      if (!m) return res.status(400).json({ error: 'This GIF could not be read' });
      return res.status(200).json({ url, moving: (m.pages || 1) > 1 });
    }
    if (!/\.(mp4|mov|m4v|webm)$/i.test(pathname)) return res.status(400).json({ error: 'Use a GIF, or an MP4, MOV or WebM video' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anim-'));
    try {
      const src = path.join(dir, 'src' + path.extname(pathname).toLowerCase()), out = path.join(dir, 'anim.gif');
      fs.writeFileSync(src, Buffer.from(await (await fetch(await readUrl(url))).arrayBuffer()));
      // WebM keeps its transparency only through the libvpx decoder. 10 s at most, 15 frames a second,
      // 720 px wide at most (a watermark logo is far smaller), each frame's transparent pixels kept clear
      await run(['-hide_banner', '-loglevel', 'error', '-y', ...(/\.webm$/i.test(src) ? ['-c:v', 'libvpx-vp9'] : []), '-t', '10', '-i', src,
        '-vf', "fps=15,scale='min(720,iw)':-2:flags=lanczos,format=rgba,split[a][b];[a]palettegen=reserve_transparent=1:stats_mode=full[p];[b][p]paletteuse=alpha_threshold=128:dither=none",
        '-loop', '0', out]);
      const gif = fs.readFileSync(out);
      // Transparent somewhere in the first frame, or it would cover the clip with a rectangle
      const st = await sharp(gif, { pages: 1 }).ensureAlpha().stats();
      if (st.channels[3].min === 255) {
        await delBlob(url).catch(() => {});
        return res.status(400).json({ error: 'This video has no transparent background, so it would cover the clip with a box. Export it as ProRes 4444 (.mov) or WebM with alpha, or use a GIF.' });
      }
      const blob = await put(pathname.replace(/\.[a-z0-9]+$/i, '.gif'), gif, { access: 'public', contentType: 'image/gif', addRandomSuffix: true });
      await delBlob(url).catch(() => {});
      console.log('[watermark-clips] animation ready', slug, parts[0], Math.round(gif.length / 1024) + ' KB');
      return res.status(200).json({ url: blob.url, moving: true });
    } catch (e) {
      console.error('[watermark-clips] animation', slug, e.message);
      return res.status(400).json({ error: 'This video could not be turned into an animation: ' + e.message });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // Brand Kit "Export GIF": the watermark with a moving logo as an animated GIF, at 4K, transparent
  if (body.action === 'exportGif') {
    const w = body.watermark || {};
    // Only files from this account's own Brand Kit are read
    const own = u => typeof u === 'string' && /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\//i.test(u) && new URL(u).pathname.startsWith(`/brand/${slug}/`);
    if (!own(w.url) || !/\.gif(\?|$)/i.test(w.url)) return res.status(400).json({ error: 'Choose a GIF logo from your Brand Kit' });
    const text = w.text && own(w.text.font) && String(w.text.value || '').trim()
      ? { value: String(w.text.value).slice(0, 60), font: w.text.font, position: /^[tb][lr]$/.test(w.text.position) ? w.text.position : 'br', size: ['s', 'm', 'l'].includes(w.text.size) ? w.text.size : 'm', color: w.text.color === 'black' ? 'black' : 'white',
        ...(w.text.sub && own(w.text.sub.font) && String(w.text.sub.value || '').trim() ? { sub: { value: String(w.text.sub.value).slice(0, 80), font: w.text.sub.font } } : {}) } : null;
    const wm = { url: w.url, position: /^[tb][lr]$/.test(w.position) ? w.position : 'bl', size: ['s', 'm', 'l'].includes(w.size) ? w.size : 'm', opacity: Math.min(1, Math.max(0.3, Number(w.opacity) || 0.9)), text };
    const frame = await animatedLogo(wm);
    if (!frame) return res.status(400).json({ error: 'This GIF has only one frame: use Export PNG' });
    const L = w.frame === 'horizontal' ? HORIZONTAL : VERTICAL;
    // Full HD (1080×1920 or 1920×1080), the size the clips are posted at: at 4K a long GIF ran the function out of memory
    const width = L.W;
    const parts = await renderWatermarkParts(wm, L, width, frame);
    const a = parts.logoAt, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmgif-'));
    try {
      fs.writeFileSync(path.join(dir, 'base.png'), parts.png);
      const out = path.join(dir, 'watermark.gif');
      // Two passes, so no frame is held in memory waiting for the palette: the palette first, then the GIF with it
      const comp = `[1:v]scale=${a.w}:${a.h}:flags=lanczos,format=rgba,colorchannelmixer=aa=${a.opacity}[g];[0:v][g]overlay=${a.left}:${a.top}:shortest=1`;
      const pal = path.join(dir, 'palette.png');
      await run(['-hide_banner', '-loglevel', 'warning', '-y', '-loop', '1', '-i', path.join(dir, 'base.png'), '-i', wm.url,
        '-filter_complex', `${comp},palettegen=reserve_transparent=1:stats_mode=full`, '-frames:v', '1', '-update', '1', pal]);
      await run(['-hide_banner', '-loglevel', 'warning', '-y', '-loop', '1', '-i', path.join(dir, 'base.png'), '-i', wm.url, '-i', pal,
        '-filter_complex', `${comp}[v];[v][2:v]paletteuse=alpha_threshold=96:dither=none`,
        '-loop', '0', out]);
      const blob = await put(`watermarks/${slug}/export-${crypto.randomBytes(6).toString('hex')}.gif`, fs.readFileSync(out), { access: 'public', contentType: 'image/gif', addRandomSuffix: false });
      return res.status(200).json({ url: blob.url, width: a.W, height: a.H });
    } catch (e) {
      console.error('[watermark-gif] export', slug, e.message);
      return res.status(500).json({ error: 'Could not make the GIF' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  const redis = redisClient();
  await redis.connect();
  try {
    if (body.action === 'sweep') {
      const swaps = await redis.hGetAll(swapsKey(slug));
      let done = 0, pending = 0;
      for (const [newId, val] of Object.entries(swaps)) {
        const { old: oldId, n: swapN } = parseSwap(val);
        let status;
        try { status = (await muxReq(auth, `/video/v1/assets/${encodeURIComponent(newId)}`)).status; }
        catch (e) { status = e.status === 404 ? 'gone' : 'unknown'; }
        if (status === 'ready') {
          // The watermarked copy is in place: a clean clip it replaced is kept hidden, a watermarked one goes
          const old = await muxReq(auth, `/video/v1/assets/${encodeURIComponent(oldId)}`).catch(() => null);
          if (old) {
            const all = old.source_asset_id ? [old, await muxReq(auth, `/video/v1/assets/${encodeURIComponent(old.source_asset_id)}`).catch(() => null)].filter(Boolean) : [old];
            if (cleanCheck(all, await markedSet(redis, slug))(old)) { const oi = socialInfo(old); await setTag(auth, oldId, oi ? tagFor(oi.artist, oi.n || swapN || 1, true) : String(old.passthrough || '').replace(/ \/\/ SOCIAL(?= \/\/|$)/i, ' // SOCIALRAW')); }
            else { await del(auth, oldId); await redis.sRem(markedKey(slug), oldId); }
          }
          await redis.hDel(swapsKey(slug), newId); done++;
        } else if (status === 'errored' || status === 'gone') {
          // The copy failed: keep the clip, drop the copy
          if (status === 'errored') await del(auth, newId).catch(() => {});
          await redis.sRem(markedKey(slug), newId);
          await redis.hDel(swapsKey(slug), newId);
        } else pending++;
      }
      // Which shown clips carry a watermark, and which aren't vertical yet
      let assets = await listAllAssets(auth);
      // Clean-up after a webhook bug (13 Oct 2026): an HQ audio upload was taken for a full recording, so
      // files were made with the whole JSON label as the artist ('{"ARTIST":…} // AUDIO' / '// THUMB'),
      // and its vertical cuts failed. Those labels are never made otherwise.
      const junk = assets.filter(a => /^\{.*\} \/\/ (AUDIO|THUMB|SOCIAL|SOCIALRAW)\b/i.test(String(a.passthrough || '').trim()));
      for (const a of junk) await del(auth, a.id).catch(() => {});
      if (junk.length) { console.log('[watermark-clips] removed', junk.length, 'files with a broken label', slug); assets = await listAllAssets(auth); }
      for (const [k, v] of Object.entries(await redis.hGetAll(`v_failed:${slug}`))) { try { if (String(JSON.parse(v).artist || '').startsWith('{')) await redis.hDel(`v_failed:${slug}`, k); } catch {} }
      const v = await finishVerticals(redis, slug, auth, assets);
      if (v.done) assets = await listAllAssets(auth);
      const isClean = cleanCheck(assets, await markedSet(redis, slug));
      const watermarked = assets.filter(a => /^.+ \/\/ SOCIAL \/\/ \d+$/i.test(String(a.passthrough || '').trim()) && !isClean(a)).map(a => a.id);
      // Clips still being drawn with a moving logo (dropped if a render never reported back)
      const anim = await redis.hGetAll(animKey(slug));
      for (const [k, at] of Object.entries(anim)) if (Date.now() - Number(at) > 20 * 60e3) { await redis.hDel(animKey(slug), k); delete anim[k]; }
      pending += Object.keys(anim).length;
      const pendingIds = Object.values(await redis.hGetAll(swapsKey(slug))).map(v => parseSwap(v).old).concat(Object.keys(anim));
      // Shown clips that aren't vertical originals yet (or watermarked copies of them): these get cut once
      const originals = new Set(await redis.sMembers(originalsKey(slug)));
      // Already portrait (e.g. a copy drawn with a moving logo, which is a new upload with no source)
      const portrait = a => (a.tracks || []).some(t => t.type === 'video' && Number(t.max_height) > Number(t.max_width));
      const byIdAll = new Map(assets.map(a => [a.id, a]));
      const horizontal = assets.filter(a => {
        const info = socialInfo(a);
        if (!info || info.hidden) return false;
        // Clips the client uploaded are never re-cut, whatever their shape
        return !originals.has(a.id) && !originals.has(a.source_asset_id) && !portrait(a) && !isUploadedClip(a) && !isUploadedClip(byIdAll.get(a.source_asset_id));
      }).map(a => a.id);
      return res.status(200).json({ done: done + v.done, pending: pending + v.pending, verticalsPending: v.pending, watermarked, horizontal, pendingIds });
    }

    // Free plan: the local / assets™ mark stays on the clips; the Artist plan takes it off
    if ((body.action === 'remove' || body.action === 'removeMaster') && await isFreePlan(redis, slug).catch(() => false))
      return res.status(403).json({ error: 'On the Free plan the local / assets™ mark stays on your clips. Move to the Artist plan in Billing to remove it.' });
    if (body.action === 'remove' || body.action === 'restore') {
      const artist = String(body.artist || '').toUpperCase().trim();
      if (!artist) return res.status(400).json({ error: 'Choose a session' });
      const only = Array.isArray(body.clipIds) && body.clipIds.length ? new Set(body.clipIds.map(String).slice(0, 60)) : null;
      const out = await removeWatermark(redis, slug, auth, artist, String(body.date || ''), only);
      if (out.error) return res.status(400).json(out);
      return res.status(200).json(out);
    }

    // The 4K long form: a watermarked copy made by Cloud Storage at the recording's full resolution, the
    // original kept. A moving (GIF) logo goes on as a still, its fullest frame: animating a logo over a
    // whole set would take hours of rendering. The copy is "ARTIST // 4KWM", tied to its recording by
    // meta.external_id, so it never counts as a session of its own.
    if (body.action === 'applyMaster' || body.action === 'removeMaster') {
      const artist = String(body.artist || '').toUpperCase().trim();
      if (!artist) return res.status(400).json({ error: 'Choose a session' });
      const assets = await listAllAssets(auth);
      const { master } = sessionClips(assets, artist, String(body.date || ''));
      if (!master) return res.status(400).json({ error: 'The full recording of this session is not in Cloud Storage.' });
      const copies = assets.filter(a => a.meta?.external_id === master.id && /\/\/ 4KWM$/i.test(String(a.passthrough || '').trim()));
      if (body.action === 'removeMaster') {
        for (const c of copies) await del(auth, c.id);
        await redis.hDel(MAC_RENDERS, `${master.id}:wm`).catch(() => {});   // not drawn on a Mac after all
        console.log('[watermark-clips] 4K watermark removed', slug, artist, copies.length);
        return res.status(200).json({ removed: copies.length });
      }
      if (copies.some(c => c.status !== 'errored')) return res.status(200).json({ started: 0, already: true });
      for (const c of copies) await del(auth, c.id).catch(() => {});   // a failed earlier try
      const wm = await resolveWatermark(redis, slug, artist, String(body.date || ''));
      if (!wm) return res.status(400).json({ error: 'The watermark is off, or there is no logo or text to apply. Set it up in Brand Kit.' });
      const [w, h] = videoSize(master);
      // Drawn in the recording's own shape (a 4:3 camera isn't 16:9): stretched to its frame on the Mac, nothing moves out of it
      const L0 = (w || 1920) >= (h || 1080) ? HORIZONTAL : VERTICAL;
      const L = w > 0 && h > 0 && Math.abs(w / h - L0.W / L0.H) > 0.01 ? { ...L0, H: Math.round(L0.W * h / w) } : L0;
      const width = Math.max(L.W, Math.round(w) || L.W);
      // A moving (GIF) logo, or a recording whose camera sent no sound: drawn again on a Mac with a™ (the GIF
      // moving, the decks' sound in), since Mux can only stamp a still and can't add sound
      const gif = !!(wm.url && /\.gif(\?|$)/i.test(wm.url));
      const mpid = master.playback_ids?.[0]?.id;
      const sound = mpid ? await longFormSound(redis, auth, mpid, slug).catch(() => null) : null;
      // Always drawn by a™ on the Mac that asked (the Apply button is only in the app)
        const frame = gif ? await animatedLogo(wm) : null;
        let base, at = null;
        if (frame) { const r = await renderWatermarkParts(wm, L, width, frame); base = r.png; at = r.logoAt; }
        else base = await renderWatermarkPng(wm, L, width);
        if (!base) return res.status(400).json({ error: 'The watermark could not be drawn. Check the logo and font in Brand Kit.' });
        const baseUrl = (await put(`watermarks/${slug}/${crypto.randomBytes(6).toString('hex')}.png`, base, { access: 'public', contentType: 'image/png', addRandomSuffix: false })).url;
        const q = await queueMacRender(redis, { slug, artist, date: String(body.date || ''), masterId: master.id, kind: 'wm', device: String(body.device || '').slice(0, 60) || null,
          wm: { base: baseUrl, gif: frame ? wm.url : null, at }, audio: sound?.silent && sound.audio ? sound.audio : null });
        return res.status(200).json({ started: 1, mac: true, ...q });
    }

    if (body.action !== 'apply') return res.status(400).json({ error: 'Unknown action' });
    const artist = String(body.artist || '').toUpperCase().trim();
    const ids = Array.isArray(body.clipIds) ? body.clipIds.map(String).slice(0, 30) : [];
    if (!artist || !ids.length) return res.status(400).json({ error: 'Choose a session with vertical clips' });

    const wm = await resolveWatermark(redis, slug, artist, String(body.date || ''));
    if (!wm) return res.status(400).json({ error: 'The watermark is off, or there is no logo or text to apply. Set it up in Brand Kit.' });

    // One overlay per clip shape and size, drawn at the clip's own resolution so it stays sharp
    const overlays = new Map();
    const overlayFor = async (w, h) => {
      const L = w > h ? HORIZONTAL : VERTICAL;
      const width = Math.max(L.W, Math.round(w) || L.W);
      const key = `${L.W}x${L.H}@${width}`;
      if (!overlays.has(key)) {
        overlays.set(key, (async () => {
          const png = await renderWatermarkPng(wm, L, width);
          if (!png) throw new Error('The watermark could not be drawn. Check the logo and font in Brand Kit.');
          return (await put(`watermarks/${slug}/${crypto.randomBytes(6).toString('hex')}.png`, png, { access: 'public', contentType: 'image/png', addRandomSuffix: false })).url;
        })());
      }
      return overlays.get(key);
    };

    // A moving (GIF) logo: each clip is drawn by ffmpeg in its own call
    const frame = await animatedLogo(wm);
    const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
    const parts = new Map();
    const partsFor = async (w, h) => {
      const L = w > h ? HORIZONTAL : VERTICAL;
      const width = Math.max(L.W, Math.round(w) || L.W);
      const key = `${L.W}x${L.H}@${width}`;
      if (!parts.has(key)) parts.set(key, (async () => {
        const r = await renderWatermarkParts(wm, L, width, frame);
        const url = (await put(`watermarks/${slug}/${crypto.randomBytes(6).toString('hex')}.png`, r.png, { access: 'public', contentType: 'image/png', addRandomSuffix: false })).url;
        return { base: url, at: r.logoAt };
      })());
      return parts.get(key);
    };
    const animating = new Set(Object.keys(await redis.hGetAll(animKey(slug))));

    const assets = await listAllAssets(auth);
    const byId = new Map(assets.map(a => [a.id, a]));
    const isClean = cleanCheck(assets, await markedSet(redis, slug));
    const { hidden, master: sessionMaster } = sessionClips(assets, artist, String(body.date || ''));
    const pendingOld = new Set(Object.values(await redis.hGetAll(swapsKey(slug))).map(v => parseSwap(v).old));
    let started = 0;
    const errors = [];
    for (const id of ids) {
      if (pendingOld.has(id) || animating.has(id)) continue;
      try {
        const clip = byId.get(id) || await muxReq(auth, `/video/v1/assets/${encodeURIComponent(id)}`);
        const pt = String(clip.passthrough || '').trim();
        const m = SUB.exec(pt);
        // Only this session's vertical clips, from this venue's own Cloud Storage
        // Clips in older tag formats are numbered by their place in the session
        const info = socialInfo(clip);
        if (!info || info.artist !== artist) { errors.push(`One clip isn't a clip of ${artist}`); continue; }
        // Only clips of this session (never another session's clips)
        if (sessionMaster && clipOwner(clip, byId, artistMasters(assets, artist)) !== sessionMaster.id) { errors.push(`One clip belongs to another session of ${artist}`); continue; }
        const n = info.n || (ids.indexOf(id) + 1);
        // Always from the clean vertical original: this clip, or the original kept hidden behind it
        let input, size;
        const kept = (hidden.get(n) || []).find(a => isClean(a) && a.status === 'ready');
        if (isClean(clip)) { input = { url: `mux://assets/${clip.id}` }; size = videoSize(clip); }
        else if (kept) { input = { url: `mux://assets/${kept.id}` }; size = videoSize(kept); }
        else { errors.push(`Clip ${String(n).padStart(2, '0')} has no clean version to start from.`); continue; }
        if (frame) {
          const src = byId.get(input.url.slice('mux://assets/'.length)) || clip;
          const pid = (src.playback_ids || [])[0]?.id;
          if (!pid) { errors.push(`Clip ${String(n).padStart(2, '0')} isn't ready yet.`); continue; }
          const p = await partsFor(size[0] || 1080, size[1] || 1920);
          await redis.hSet(animKey(slug), id, String(Date.now()));
          await fetch(`${origin}/api/watermark-clips`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
            body: JSON.stringify({ action: 'animate', job: signJob({ kind: 'wm-gif', slug, artist, n, oldId: id, pid, dur: Math.ceil(Number(src.duration) || 0) || null, vw: size[0] || 1080, vh: size[1] || 1920, base: p.base, gif: wm.url, at: p.at, masterId: sessionMaster?.id || null }) }) })
            .catch(e => errors.push('Could not start clip ' + n + ': ' + e.message));
          started++;
          continue;
        }
        const overlayUrl = await overlayFor(size[0] || 1080, size[1] || 1920);
        const copy = await muxReq(auth, '/video/v1/assets', {
          method: 'POST',
          body: JSON.stringify({
            input: [input, { url: overlayUrl, overlay_settings: { vertical_align: 'top', horizontal_align: 'left', width: '100%', opacity: '100%' } }],
            playback_policy: playbackPolicy(), video_quality: await videoQuality(slug),
            passthrough: tagFor(artist, n),
            ...(sessionMaster ? { meta: { external_id: sessionMaster.id } } : {}),
            static_renditions: [{ resolution: 'highest' }],
          }),
        });
        await redis.hSet(swapsKey(slug), copy.id, JSON.stringify({ old: id, n }));
        await redis.sAdd(markedKey(slug), copy.id);
        started++;
      } catch (e) {
        errors.push(e.message);
      }
    }
    if (errors.length) console.error('[watermark-clips]', slug, errors.join(' | '));
    if (!started && errors.length) return res.status(502).json({ error: errors[0] });
    return res.status(200).json({ started, skipped: ids.length - started - errors.length, failed: errors.length });
  } catch (e) {
    console.error('[watermark-clips]', e.message);
    return res.status(500).json({ error: e.message });
  } finally {
    await redis.quit().catch(() => {});
  }
}
