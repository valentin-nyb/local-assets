import './_report.js';   // errors go to Rollbar
import { bput as put } from './_brandstore.js';
import { muxUrlAuto, playbackPolicy } from './_signing.js';
import { processCameraRecording, fullWaitKey, fullOfKey, notePending } from './_camera-recording.js';
import { thumbnailPrefix, encodeThumbPassthrough } from './_thumbnails.js';
import { redisClient } from './_redis.js';
import { startVerticals, venueForAsset, startAudioOnly } from './_verticals.js';
import crypto from 'crypto';
import { freshVenues, registryWebhookSecrets, accountsOfWebhookSecret, artistOf, getVenuesConfig, getMuxAuthForVenue } from './_venues.js';
import { assetsChanged, thumbsChangedNow } from './_asset-cache.js';
import { notifyClips, notifyEdit } from './_links.js';
import { waiting, upKey, release, sessionOf } from './_keep4k.js';

// Signature check: every event must be signed by one of our Mux environments' webhook secrets
// (<ACCOUNT>_MUX_WEBHOOK_SECRET for each account, and MUX_WEBHOOK_SECRET).
// Header "mux-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of '<t>.<raw body>'>"; at most 5 minutes old.
export const config = { api: { bodyParser: false } };
// Sign-ups' environments keep their secret in the account registry (Accounts → Ready video storage).
const webhookSecrets = () => [...Object.entries(process.env)
    .filter(([k, v]) => v && (k === 'MUX_WEBHOOK_SECRET' || /_MUX_WEBHOOK_SECRET$/.test(k)))
    .map(([, v]) => v.trim()), ...registryWebhookSecrets()];
function signedByMux(raw, header) {
    const parts = Object.fromEntries(String(header || '').split(',').map(p => p.trim().split('=')).filter(x => x.length === 2));
    const t = Number(parts.t), sig = String(parts.v1 || '');
    if (!t || !/^[0-9a-f]{64}$/.test(sig) || Math.abs(Date.now() / 1000 - t) > 300) return false;
    // The secret that signed it: which account's environment sent the event (venueForAsset asks that one first)
    return webhookSecrets().find(secret => {
        const want = crypto.createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex');
        return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
    }) || false;
}
function rawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

// Every venue has its own Mux environment: each event is handled with the keys of the venue
// whose Cloud Storage holds the asset (found by asking each venue's environment).

// MASTER uploads have no " // " in passthrough (e.g. "DRAKE")
// Sub-assets have " // " (e.g. "DRAKE // AUDIO", "DRAKE // SOCIAL // 01")
function isMasterAsset(passthrough) {
    if (!passthrough) return false;
    const pt = passthrough.toUpperCase().trim();
    return pt.length > 0 && !pt.includes(' // ');
}
// The artist of a full recording (4K long form), or null for anything else: HQ audio, clips, thumbnails,
// or uploads without a video track. Labels are "ARTIST" or JSON { artist, date, camera }.
function masterArtist(rawPassthrough, tracks) {
    if (Array.isArray(tracks) && tracks.length && !tracks.some(t => t.type === 'video')) return null;
    const pt = String(rawPassthrough || '').trim();
    if (!pt) return null;
    if (pt.startsWith('{')) {
        try {
            const o = JSON.parse(pt);
            const cam = String(o?.camera || 'MASTER').toUpperCase().trim();
            const artist = String(o?.artist || '').toUpperCase().trim();
            return artist && !['AUDIO', 'SOCIAL', 'SOCIALRAW', 'THUMB'].includes(cam) ? artist : null;   // any camera: Master, Booth, PTZ
        } catch { return null; }
    }
    return isMasterAsset(pt) ? pt.toUpperCase() : null;
}

async function decksAudio(found, data, playbackId) {
  let o = null; try { o = JSON.parse(String(data.passthrough || '')); } catch {}
  const isDecks = o && String(o.camera || '').toUpperCase() === 'AUDIO';
  if (!isDecks) return;
  const hasVideo = (data.tracks || []).some(t => t.type === 'video');
  const redis = redisClient();
  await redis.connect();
  try {
    if (hasVideo && data.source_asset_id) {
      // A set cut from the decks' recording (calendar): make it audio-only
      if (await redis.set(`aud_job:${data.id}`, '1', { NX: true, EX: 86400 })) await startAudioOnly(found.slug, { ...data, playback_ids: data.playback_ids || [{ id: playbackId }] });
    } else if (!hasVideo) {
      // The audio-only copy is ready: the video version it replaces goes
      const swap = JSON.parse(await redis.get(`aud_swap:${data.id}`) || 'null');
      if (swap?.old) {
        // Only a full copy replaces it: one cut short (the copy stopped early) keeps the recording it came from
        const old = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(swap.old)}`, { headers: { Authorization: found.auth }, signal: AbortSignal.timeout(10000) })
          .then(r => r.ok ? r.json() : null).then(j => j?.data || null).catch(() => null);
        const was = Number(old?.duration) || 0, now = Number(data.duration) || 0;
        if (!old || was - now > Math.max(5, was * 0.01)) {
          // The short copy (made here, never anyone else's) goes; the full recording stays as the HQ audio
          console.error('[decks-audio] audio-only copy shorter than the recording: copy removed, recording kept', swap.old, Math.round(was) + 's', data.id, Math.round(now) + 's');
          if (old) await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(data.id)}`, { method: 'DELETE', headers: { Authorization: found.auth } }).catch(() => {});
          await redis.del(`aud_swap:${data.id}`);
          return;
        }
        await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(swap.old)}`, { method: 'DELETE', headers: { Authorization: found.auth } }).catch(() => {});
        await redis.del(`aud_swap:${data.id}`);
        console.log('[decks-audio] replaced', swap.old, 'with audio-only', data.id);
      }
    }
  } finally { await redis.quit().catch(() => {}); }
}

// ── 1. AUDIO EXTRACTION ──────────────────────────────────────────────
async function createAudioAsset(auth, assetId, artistName) {
    const tag = artistName + ' // AUDIO';
    console.log(`[Audio] Creating: ${tag}`);
    const result = await fetch('https://api.mux.com/video/v1/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({
            input: [{ url: `mux://assets/${assetId}` }],
            playback_policy: playbackPolicy(), video_quality: 'basic',
            passthrough: tag,
            static_renditions: [{ resolution: 'audio-only' }]
        })
    });
    const data = await result.json();
    console.log(`[Audio] Created: ${data.data?.id || JSON.stringify(data.error || data)}`);
    return data.data;
}

// ── 2. SOCIAL VERTICAL CLIPS ─────────────────────────────────────────
async function createSocialClips(auth, found, assetId, artistName, duration) {
    const clipCount = Math.min(Math.floor(duration / 30), 5);
    if (clipCount < 1) {
        console.log('[Social] Video too short for clips');
        return;
    }

    // Request AI subtitles so highlights can supplement later
    try {
        await fetch(`https://api.mux.com/video/v1/assets/${assetId}/tracks`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth },
            body: JSON.stringify({ type: 'text', text_type: 'generated_subtitles', language_code: 'en', name: 'Internal_AI', passthrough: 'AI_Tracker' }),
        });
        console.log('[Social] Requested AI track for future highlights');
    } catch (e) {
        console.log('[Social] AI track skipped:', e.message);
    }

    // Vertical originals (9:16, 1080×1920), cut once from the full recording by api/vertical-clips.js.
    // They are kept as the originals; a Brand Kit watermark only ever goes on copies of them.
    const redis = redisClient();
    await redis.connect();
    try {
        const n = await startVerticals(redis, found.slug, found.asset, artistName, 'https://local-assets.com');
        console.log(`[Social] Cutting ${n} vertical clips for ${artistName} (${found.slug})`);
    } finally {
        await redis.quit().catch(() => {});
    }
}

// ── 3. THUMBNAIL GENERATION ──────────────────────────────────────────
// Frames from the recording, saved like uploaded thumbnails (api/_thumbnails.js: Vercel Blob, matched to the
// session by "ARTIST // THUMB // D:<date> // NN"). Not Mux assets: Mux can't make a video of a single picture.
async function createThumbnails(auth, slug, artistName, playbackId, duration, createdAt, sessionDate = '') {
    const count = Math.min(5, Math.max(3, Math.floor(duration / 60)));
    const interval = duration / (count + 1);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(sessionDate) ? sessionDate : new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date((Number(createdAt) || Date.now() / 1000) * 1000));

    for (let i = 0; i < count; i++) {
        const time = Math.round(interval * (i + 1));
        const tag = artistName + ' // THUMB // D:' + date + ' // ' + String(i + 1).padStart(2, '0');
        // Mux reads the frame itself to make the thumbnail: signed for a day when the video is signed
        const imageUrl = await muxUrlAuto(auth, `https://image.mux.com/${playbackId}/thumbnail.jpg?width=1920&height=1080&fit_mode=smartcrop&time=${time}`, 86400);
        console.log(`[Thumb] ${i + 1}/${count}: ${tag} @ ${time}s`);
        try {
            const imgRes = await fetch(imageUrl);
            if (!imgRes.ok) throw new Error(`Image fetch failed: ${imgRes.status}`);
            const blob = await put(`${thumbnailPrefix(slug)}${encodeThumbPassthrough(tag)}__${Date.now()}.jpg`, Buffer.from(await imgRes.arrayBuffer()),
                { access: 'public', contentType: 'image/jpeg', addRandomSuffix: true });
            console.log(`[Thumb] Saved: ${blob.pathname}`);
        } catch (e) {
            console.error(`[Thumb] ${i + 1} error:`, e.message);
        }
    }
    await thumbsChangedNow(slug);   // shown on the next page load, not a minute later
}

// A camera recording that became a session as it is (one camera, not cut by the calendar), or the one camera
// of a set meant for an auto edit that only one camera filmed: its vertical clips and thumbnails, once
// (api/_camera-recording.js, api/camera-schedule.js). Never its HQ audio: that only ever comes from the decks.
export async function cameraPipeline(found, artist, date) {
    const a = found?.asset, pid = a?.playback_ids?.[0]?.id, duration = Number(a?.duration) || 0;
    if (!a || !pid || !artist || duration <= 10) return;
    const rc = redisClient(); await rc.connect();
    let first = false;
    let noClips = false;
    let held = false;
    try {
        // Kept in 4K: this 1080p session's clips and thumbnails come from its 4K (api/_keep4k.js), or from it once
        // it stops waiting (so pipe_ready isn't set yet)
        held = await waiting(rc, a.id);
        if (!held) { first = !!(await rc.set(`pipe_ready:${a.id}`, '1', { NX: true, EX: 30 * 86400 })); noClips = !!(await rc.exists(`noclips:${a.id}`)); }
    } finally { await rc.quit().catch(() => {}); }
    if (held) { console.log(`[Pipeline] camera session "${artist}" ${a.id}: waiting for its 4K`); return; }
    if (!first) return;
    console.log(`[Pipeline] camera session "${artist}" (${Math.round(duration)}s): ${noClips ? 'thumbs (clips off)' : 'clips + thumbs'}`);
    const results = await Promise.allSettled([
        noClips ? Promise.resolve(null) : createSocialClips(found.auth, found, a.id, artist, duration),
        createThumbnails(found.auth, found.slug, artist, pid, duration, a.created_at, date),
    ]);
    for (const r of results) if (r.status === 'rejected') console.error('[Pipeline] camera session failed:', r.reason?.message);
}

// Kept in 4K: the 4K that a™ uploaded from the venue's Mac takes its 1080p session's place (api/_keep4k.js). Only
// that one 1080p recording is deleted, and only when the 4K is the same session (artist, date, camera) and covers
// it (90% of its length or more); otherwise the 1080p stays and the 4K goes. Either way the session carries on.
async function replaceWith4k(rc, auth, slug, k4, oldId, segs = null) {
    const asset = (id, init = {}) => fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(id)}`, { ...init, headers: { Authorization: auth }, signal: AbortSignal.timeout(15000) });
    const r = await asset(oldId);
    if (!r.ok && r.status !== 404) throw new Error(`the 1080p session couldn't be read (${r.status})`);
    const old = r.ok ? (await r.json()).data : null;
    const tags = pt => { try { const o = JSON.parse(String(pt || '')) || {}; return [o.artist, o.date, o.camera || 'MASTER'].map(v => String(v || '').toUpperCase().trim()).join('|'); } catch { return ''; } };
    const same = old && tags(old.passthrough) && tags(old.passthrough) === tags(k4.passthrough);
    // How long the 4K spans by the clock: a reconnect's gap is left out of its picture, not out of the set
    const last = segs && segs.length ? segs[segs.length - 1] : null;
    const span = last ? (last.start + last.dur * 1000 - segs[0].start) / 1000 : Number(k4.duration);
    const covers = old && span >= Number(old.duration) * 0.9 - 5;
    let kept = k4;
    if (!old) console.log('[keep4k] the 1080p session is gone already: the 4K is the session', k4.id);
    else if (same && covers) {
        await asset(oldId, { method: 'DELETE' });
        console.log(`[keep4k] ${slug}: 4K ${k4.id} (${Math.round(k4.duration)}s) replaces the 1080p ${oldId} (${Math.round(old.duration)}s)`);
    } else {
        await asset(k4.id, { method: 'DELETE' });
        kept = old;
        console.log(`[keep4k] ${slug}: 4K ${k4.id} (${Math.round(k4.duration)}s) ${same ? 'too short' : 'not the same session'}: the 1080p ${oldId} (${Math.round(old.duration)}s) stays`);
    }
    // The 4K that stays: each part's real time, for the auto edit (api/multicam.js)
    if (kept === k4 && segs && segs.length) await rc.set(`k4_clock:${k4.id}`, JSON.stringify(segs), { EX: 90 * 86400 });
    await release(rc, slug, oldId);
    // The session's clips and thumbnails (one camera) or its auto edit (several): api/camera-schedule.js
    const s = sessionOf(kept.passthrough);
    if (s) await notePending(rc, slug, s.artist, s.date);
}

// A camera's uncut recording, kept only until every set cut from it is ready (api/_camera-recording.js).
// A cut that fails keeps it (failed = true): nothing is lost.
async function dropUncut(auth, clipId, failed) {
  if (!(process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL)) return;
  const r = redisClient(); await r.connect();
  try {
    const full = await r.get(fullOfKey(clipId));
    if (!full) return;
    await r.del(fullOfKey(clipId));
    if (failed) { await r.del(fullWaitKey(full)); console.log('[Webhook] a cut set failed: uncut recording kept', full); return; }
    if (!(await r.exists(fullWaitKey(full)))) return;   // a cut failed earlier
    await r.sRem(fullWaitKey(full), clipId);
    if (await r.sCard(fullWaitKey(full)) > 0) return;
    await r.del(fullWaitKey(full));
    const d = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(full)}`, { method: 'DELETE', headers: { Authorization: auth }, signal: AbortSignal.timeout(10000) });
    console.log('[Webhook] every set is ready: uncut recording removed', full, d.status);
  } finally { await r.quit().catch(() => {}); }
}

// ── WEBHOOK HANDLER ──────────────────────────────────────────────────
// Minutes Mux encoded this month, by account and kind (vod|live : quality : resolution); Redis hash mux_ledger:<YYYY-MM>
async function noteEncoded(slug, a) {
  const min = (Number(a.duration) || 0) / 60;
  if (!min || !(process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL)) return;
  const r = redisClient(); await r.connect();
  try {
    if (!(await r.set(`mux_ledgered:${a.id}`, '1', { NX: true, EX: 60 * 86400 }))) return;
    const q = ({ baseline: 'basic', smart: 'plus' })[a.encoding_tier] || a.video_quality || 'plus';
    const tier = a.resolution_tier || (a.max_stored_resolution === 'Audio only' ? 'audio-only' : '1080p');
    const month = new Date((Number(a.created_at) || Date.now() / 1000) * 1000).toISOString().slice(0, 7);
    await r.hIncrByFloat(`mux_ledger:${month}`, `${slug || '?'}|${a.live_stream_id ? 'live' : 'vod'}:${q}:${tier}`, Math.round(min * 1000) / 1000);
  } finally { await r.quit().catch(() => {}); }
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).send('Use POST');

    const raw = await rawBody(req);
    await freshVenues(60000);
    const signedWith = signedByMux(raw, req.headers['mux-signature']);
    if (!signedWith) {
        // No signature at all: not Mux (a probe or a test call), kept out of Rollbar. A signature that doesn't
        // match any of our secrets is a real problem (a webhook secret out of date): reported.
        if (!req.headers['mux-signature']) console.warn('[Webhook] rejected: unsigned request (not from Mux)');
        else console.error('[Webhook] rejected: not signed by one of our Mux environments');
        return res.status(401).send('Invalid signature');
    }
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).send('Invalid JSON'); }
    const { type, data } = body;

    // A video added, ready, changed or deleted in this storage: every screen's copy of its video list is out of date
    // (signed with the shared secret, the storage isn't known: every account's)
    if (/^video\.asset\./.test(String(type || ''))) {
        const cfg = getVenuesConfig(), r = redisClient();
        try { await r.connect(); const mine = accountsOfWebhookSecret(signedWith); for (const slug of (mine.length ? mine : Object.keys(cfg))) await assetsChanged(r, getMuxAuthForVenue({ slug, ...cfg[slug] })); }
        catch (e) { console.warn('[Webhook] list version', e.message); } finally { await r.quit().catch(() => {}); }
    }

    // ── ASSET READY ──────────────────────────────────────────────────
    if (type === 'video.asset.ready') {
        const assetId = data.id || data.asset_id;
        const passthrough = (data.passthrough || '').toUpperCase().trim();
        const duration = data.duration || 0;
        const playbackId = data.playback_ids?.[0]?.id;
        const found = await venueForAsset(assetId, accountsOfWebhookSecret(signedWith));
        // Mux charges for encoding as soon as a video is ready, even if it's deleted later: note its minutes
        // for this month (Billing → What Mux charges), once per video
        await noteEncoded(found?.slug || '', data).catch(e => console.error('[Webhook] encode ledger', e.message));
        // Deleted before this message came (seconds streamed outside a session, or a part cut by Stop set):
        // nothing to do, and not an error
        if (found?.gone) { console.log('[Webhook] asset.ready for a recording already deleted', assetId); return res.status(200).send('Already deleted'); }
        if (!found) { console.error('[Webhook] No venue Cloud Storage holds', assetId); return res.status(200).send('Unknown asset'); }
        const auth = found.auth;

        // A set cut from a camera's uncut recording: when the last one is ready, the uncut recording goes
        await dropUncut(auth, assetId, false).catch(e => console.error('[Webhook] uncut recording', e.message));

        // Kept in 4K: an upload from the venue's Mac replaces its 1080p session; the session carries on from the
        // auto edit's queue (api/camera-schedule.js), so none of the upload pipeline below runs for it
        let isK4 = false;
        if (data.upload_id && !data.live_stream_id) {
            const rc = redisClient();
            try {
                await rc.connect();
                let up = null; try { up = JSON.parse(await rc.get(upKey(data.upload_id)) || 'null'); } catch {}
                if (up?.replaces && up.slug === found.slug) {
                    isK4 = true;
                    await replaceWith4k(rc, auth, found.slug, data, up.replaces, Array.isArray(up.segs) ? up.segs : null);
                    await rc.del(upKey(data.upload_id));
                }
            } catch (e) { console.error('[keep4k]', assetId, e.message); }
            finally { await rc.quit().catch(() => {}); }
        }

        console.log(`[Webhook] asset.ready — id:${assetId} pt:"${passthrough}" dur:${duration}s`);

        // An angle filmed on an iPad or phone (Film here), or decks recorded there, uploaded after the set:
        // the session's auto edit waits for it, and starts (or is made again, if not confirmed yet) once it's in
        if (!data.live_stream_id && found.slug) {
            let o = null; try { o = JSON.parse(String(data.passthrough || '')); } catch {}
            const cam = String(o?.camera || '').toUpperCase();
            if (o?.artist && o?.date && !['EDIT', 'SOCIAL', 'SOCIALRAW', 'THUMB'].includes(cam) && Number(duration) > 60) {
                const r = redisClient();
                try { await r.connect(); await notePending(r, found.slug, o.artist, o.date); }
                catch (e) { console.warn('[Webhook] auto edit note', e.message); }
                finally { await r.quit().catch(() => {}); }
            }
        }

        // Decks audio: a recording that arrived as video becomes audio-only; the audio copy replaces it
        await decksAudio(found, data, playbackId).catch(e => console.error('[decks-audio]', e.message));

        // Set asset name = passthrough + date
        try {
            // Keep a title given at upload; an upload's passthrough can be JSON ({artist, date, camera}), named from its parts
            if (passthrough && !data.live_stream_id && !data.meta?.title) {
                let name = passthrough, when = (data.created_at || Date.now() / 1000) * 1000;
                try { const o = JSON.parse(passthrough); if (o && o.artist) { name = String(o.artist).toUpperCase() + (o.camera ? ' // ' + String(o.camera).toUpperCase() : ''); if (o.date) when = Date.parse(o.date + 'T12:00:00Z') || when; } } catch {}
                const dateStr = new Date(when).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).toUpperCase();
                await fetch(`https://api.mux.com/video/v1/assets/${assetId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ meta: { title: name + ' — ' + dateStr } }) });
            }
        } catch (e) {
            console.log('Title update failed:', e.message);
        }

        // A vertical clip uploaded by the account (api/get-upload-url.js): the artist and those linked hear of it
        if (data.meta?.creator_id === 'la-upload') {
            try {
                let date = ''; try { date = JSON.parse(data.passthrough || '').date || ''; } catch {}
                const rc = redisClient(); await rc.connect();
                try { await notifyClips(rc, found.slug, getVenuesConfig()[found.slug], artistOf(data), date); } finally { await rc.quit().catch(() => {}); }
            } catch (e) { console.error('[Webhook] clips note', e.message); }
        }

        // The auto edit of a set is ready: the account hears of it in the bell, to watch and confirm it
        try {
            let o = {}; try { o = JSON.parse(String(data.passthrough || '')) || {}; } catch {}
            if (String(o.camera || '').toUpperCase() === 'EDIT' && o.artist) {
                const rc = redisClient(); await rc.connect();
                try { await notifyEdit(rc, found.slug, getVenuesConfig()[found.slug], o.artist, o.date || '', assetId); } finally { await rc.quit().catch(() => {}); }
            }
        } catch (e) { console.error('[Webhook] edit note', e.message); }

        // ── AUTO-PIPELINE: only for MASTER assets ────────────────────
        // Camera recordings are handled when the broadcast ends (video.asset.live_stream_completed)
        const artist = masterArtist(data.passthrough, data.tracks);
        // One camera of a multi-camera set: the clips come from the multi-camera edit instead
        let multiCam = false; try { multiCam = !!JSON.parse(String(data.passthrough || '')).multi; } catch {}
        if (multiCam) console.log(`[Pipeline] "${artist}" is one camera of a multi-camera set: waiting for the edit`);
        // An angle filmed on an iPad or phone (Film here): part of the session's auto edit, whose clips are the
        // session's. If it turns out to be the only camera, it gets its own (api/camera-schedule.js).
        let angle = false; try { const o = JSON.parse(String(data.passthrough || '')); const c = String(o?.camera || 'MASTER').toUpperCase(); angle = !!(o?.date && !['MASTER', 'EDIT'].includes(c)); } catch {}
        if (angle && !data.live_stream_id) console.log(`[Pipeline] "${artist}" ${assetId} is an angle of the session: clips come from its auto edit`);
        if (!data.live_stream_id && !multiCam && !angle && artist && duration > 10 && playbackId && !isK4) {
            console.log(`[Pipeline] MASTER "${artist}" (${Math.round(duration)}s) — generating audio + clips + thumbs...`);

            // Once per recording (Mux can send "ready" again), and only when the recording has sound
            // An auto edit's sound is the decks recording the session already has: no second HQ audio made from it
            let isEdit = false; try { isEdit = String(JSON.parse(String(data.passthrough || '')).camera || '').toUpperCase() === 'EDIT'; } catch {}
            const hasSound = !isEdit && (data.tracks || []).some(t => t.type === 'audio');
            let firstReady = true;
            try {
                const rc = redisClient(); await rc.connect();
                try { firstReady = !!(await rc.set(`pipe_ready:${assetId}`, '1', { NX: true, EX: 30 * 86400 })); } finally { await rc.quit().catch(() => {}); }
            } catch (e) { console.error('[Pipeline] dedupe', e.message); }
            if (!firstReady) { console.log(`[Pipeline] "${artist}" ${assetId} already handled`); return res.status(200).send('OK'); }
            if (!hasSound) console.log(`[Audio] "${artist}" ${assetId} has no sound: no HQ audio made from it`);
            // "Make vertical clips automatically" off on the camera that filmed it (api/_camera-recording.js)
            let noClips = false, held = false, camSet = false;
            try { const rc = redisClient(); await rc.connect(); try { noClips = !!(await rc.exists(`noclips:${assetId}`)); held = await waiting(rc, assetId); camSet = !!(await rc.exists(`nohq:${assetId}`)); } finally { await rc.quit().catch(() => {}); } } catch {}
            // A set cut from a camera's recording: the HQ audio only ever comes from the decks, never a camera's sound
            if (camSet && hasSound) console.log(`[Audio] "${artist}" ${assetId} is a camera's set: no HQ audio from its sound`);
            if (noClips) console.log(`[Social] "${artist}" ${assetId}: vertical clips are off for this camera`);
            // Kept in 4K: nothing now; its clips and thumbnails come from its 4K, or from it if no 4K comes
            // (api/_keep4k.js), so its pipe_ready mark is taken off again
            if (held) {
                console.log(`[Pipeline] "${artist}" ${assetId}: waiting for its 4K`);
                const rc = redisClient(); await rc.connect();
                try { await rc.del(`pipe_ready:${assetId}`); } finally { await rc.quit().catch(() => {}); }
                return res.status(200).send('OK');
            }
            const results = await Promise.allSettled([
                hasSound && !camSet ? createAudioAsset(auth, assetId, artist) : Promise.resolve(null),
                noClips ? Promise.resolve(null) : createSocialClips(auth, found, assetId, artist, duration),
                createThumbnails(auth, found.slug, artist, playbackId, duration, data.created_at),
            ]);

            for (const r of results) {
                if (r.status === 'rejected') console.error('[Pipeline] Failed:', r.reason?.message);
            }
            console.log(`[Pipeline] Done for "${artist}"`);
        }
    }

    // A set cut from a camera recording failed: its uncut recording is kept
    if (type === 'video.asset.errored' && !data?.live_stream_id && data?.id) await dropUncut(null, data.id, true).catch(e => console.error('[Webhook] uncut recording', e.message));
    // Kept in 4K: a 4K upload from the venue's Mac that failed: its 1080p session carries on as it is (api/_keep4k.js)
    if (type === 'video.asset.errored' && data?.upload_id && !data?.live_stream_id) {
        const rc = redisClient();
        try {
            await rc.connect();
            let up = null; try { up = JSON.parse(await rc.get(upKey(data.upload_id)) || 'null'); } catch {}
            if (up?.replaces) {
                const job = await release(rc, up.slug, up.replaces);
                await rc.del(upKey(data.upload_id));
                const s = sessionOf(job?.pt);
                if (s) await notePending(rc, up.slug, s.artist, s.date);
                console.log(`[keep4k] ${up.slug}: the 4K upload failed, the 1080p ${up.replaces} carries on`);
            }
        } catch (e) { console.error('[keep4k] failed upload', e.message); }
        finally { await rc.quit().catch(() => {}); }
    }
    // A clip, cut set or upload that failed: the team hears of it (once an hour per account, however many failed)
    if (type === 'video.asset.errored' && !data?.live_stream_id && data?.id && (process.env.UPSTASH_REDIS_URL || process.env.REDIS_URL)) {
        const slug = accountsOfWebhookSecret(signedWith)[0] || '';
        const venue = (slug && getVenuesConfig()[slug]?.name) || slug || 'an account';
        let what = String(data.passthrough || ''); try { const o = JSON.parse(what); what = [o.artist, o.title || o.kind].filter(Boolean).join(' · ') || what; } catch {}
        const r = redisClient();
        try {
            await r.connect();
            const { alertTeam } = await import('./_alerts.js');
            await alertTeam(r, { key: `clipfail:${slug || 'unknown'}`, everyMs: 3600e3, subject: `A video failed at ${venue}`,
                lines: [`${what || 'A video'} (${data.id}) couldn't be processed: ${(data.errors?.messages || []).join('; ') || data.errors?.type || 'no reason given'}.`, 'Further failures for this account in the next hour aren\'t emailed; they\'re in the logs.'] });
        } catch (e) { console.error('[Webhook] clip failure alert', e.message); }
        finally { await r.quit().catch(() => {}); }
    }

    // ── BROKEN CAMERA RECORDINGS ARE NEVER KEPT ──
    // A camera or decks stream that connects and drops (a device cutting out, a reconnect) leaves a recording
    // Mux can't process, or one only seconds long. Those hold nothing usable: they're deleted straight away,
    // so they never fill Cloud Storage or System Health.
    if (data?.live_stream_id && (type === 'video.asset.errored' || (type === 'video.asset.live_stream_completed' && Number(data.duration) > 0 && Number(data.duration) < 15))) {
        const assetId = data.id;
        try {
            const found = await venueForAsset(assetId, accountsOfWebhookSecret(signedWith));
            const a = found?.asset;
            // Checked again with Mux before deleting: still a live recording, and still broken or seconds long
            if (a && a.live_stream_id && (a.status === 'errored' || (a.status === 'ready' && Number(a.duration) < 15))) {
                const r = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(assetId)}`, { method: 'DELETE', headers: { Authorization: found.auth }, signal: AbortSignal.timeout(10000) });
                console.log('[Webhook] removed broken camera recording', found.slug, assetId, a.status, Math.round(Number(a.duration) || 0) + 's', r.status);
                return res.status(200).send('Broken recording removed');
            }
        } catch (e) { console.error('[Webhook] broken recording cleanup', assetId, e.message); }
    }

    // ── CAMERA BROADCAST ENDED → sessions per artist + vertical clips ──
    if (type === 'video.asset.live_stream_completed') {
        try { await processCameraRecording(data); }
        catch (e) {
            console.error('[camera-rec] failed:', e.message);
            // Nothing was saved: an error answer makes the webhook come again, so the recording gets its session
            if (e.retry) return res.status(500).send('Camera recording not processed yet');
        }
    }

    // AI captions finishing no longer cut extra clips: vertical originals are cut once (api/_verticals.js)

    res.status(200).send('Webhook handled');
}