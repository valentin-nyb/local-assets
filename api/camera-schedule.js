import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { getVenuesConfig, getMuxAuthForVenue } from './_venues.js';
import { calendarKey, fetchEvents, withEventArtists } from './_calendar.js';
import { pendingKey, sweepUnsaved, notePending } from './_camera-recording.js';
import { sessionSources, startMulticam } from './multicam.js';
import { listAllAssets } from './_verticals.js';
import { inSession, openSession, closeSession, isManaged, managedKey, splitKey, broadcastStart, splitBroadcast } from './_cam-sessions.js';
import { viscaFor, privateHost } from './_visca.js';
import { cmdsKey, seenKey } from './camera-relay.js';
import { fillWaiting } from './_mux-pool.js';
import { cameraPipeline } from './mux-webhook.js';
import { JOB_MS, jobsOf, release, waiting as waiting4k, sessionOf } from './_keep4k.js';
import { checkStream, healthKey } from './_stream-health.js';
import { eachClient, withLock } from './_each-client.js';
import { alertTeam } from './_alerts.js';
import { liveStreamsChanged } from './_live.js';
const venueName = slug => getVenuesConfig()[slug]?.name || slug;

// Cameras and the venue calendar (Vercel cron, every minute).
// A camera's Mux live stream is open while Camera Control is open somewhere (so it shows live; Mux bills
// every minute a stream is open) and during sessions, and closed otherwise. Sessions are what is kept: a set in the calendar (from shortly before it to shortly after) or one made
// with Create a session. When one starts or ends the broadcast is cut, so every session is its own
// recording (api/_camera-recording.js saves it for the DJ, and deletes what was streamed outside sessions).

const BEFORE_MS = 2 * 60e3;   // open 2 min before a set
const AFTER_MS = 2 * 60e3;    // close 2 min after it ends
const stateKey = streamId => `cam_sched:${streamId}`;
// "Sleep between sets" (OBSBOT): woken 30 min before a set (time to start up and find focus), put to standby
// when no set is on or due within 30 min, nobody watches in Camera Control and no session is running
const WAKE_MS = 30 * 60e3;
const powerKey = streamId => `cam_power:${streamId}`;
// Each calendar is downloaded every 3 minutes, not every minute (a set added 3 min before it starts can open up to
// 3 min late; Google's own calendar links often take longer than that to show a change anyway)
const CAL_REUSE_MS = 3 * 60e3;

async function mux(auth, path, method = 'GET') {
  const r = await fetch('https://api.mux.com' + path, { method, headers: { Authorization: auth }, signal: AbortSignal.timeout(10000) });
  if (!r.ok && r.status !== 404) throw new Error(`Video storage ${r.status} on ${path}`);
  return r.status === 404 ? null : r.json().catch(() => ({}));
}

// When the cameras of a venue open and close next (for Camera Control)
export function scheduleWindow(events, now = Date.now()) {
  // An all-day event ("Closed", "Holiday") isn't a set: it never opens the cameras
  events = events.filter(e => !e.allDay);
  // Back to back, the set starting next takes over from its opening (2 min before), so stopping one early
  // never keeps the next one's cameras closed
  const on = events.filter(e => e.start - BEFORE_MS <= now && now < e.end + AFTER_MS).pop();
  const next = events.find(e => e.start - BEFORE_MS > now);
  return { open: !!on, current: on || null, closesAt: on ? on.end + AFTER_MS : null, opensAt: next ? next.start - BEFORE_MS : null, next: next || null };
}

// Mux ends a live broadcast after 12 hours, wherever that falls: on a long night of back-to-back sets (one
// session, so one broadcast) it cut an artist's set in two, and the edit kept only the longer part. Once a
// broadcast has run SPLIT_AFTER_MS, it is ended at the next set change instead (the cameras reconnect into a
// new recording within seconds), so every set stays whole in one recording. Returns that set's start, or null.
const SPLIT_AFTER_MS = 6 * 3600e3;
export function splitBoundary(events, now, broadcastFrom) {
  if (!broadcastFrom || now - broadcastFrom < SPLIT_AFTER_MS) return null;
  // A set starting within the next minute (this runs every minute): the camera is cut exactly then. One that
  // started in the last few minutes and wasn't cut (the run before stopped first) is cut straight away
  const starts = events.filter(e => !e.allDay).map(e => e.start).filter(t => t > broadcastFrom && t > now - 180e3 && t - now <= 65e3).sort((a, b) => a - b);
  return starts[0] || null;
}

// One client's cameras: opened and closed for its sessions and Camera Control, woken and put to sleep
async function camerasOf(redis, slug, auth, cams, now, changes) {
  const url = await redis.get(calendarKey(slug));
  let win = null, events = [];
  const splits = [];   // cameras whose long broadcast is ended at the next set change
  if (url) {
    try { events = await withEventArtists(redis, slug, await fetchEvents(url, now - 24 * 3600e3, now + 24 * 3600e3, redis, { reuseMs: CAL_REUSE_MS })); win = scheduleWindow(events, now); }
    catch (e) { console.error('[camera-schedule] calendar', slug, e.message); return; }   // unreadable calendar: change nothing
  }
  // Someone has Camera Control open (api/cameras.js "viewing", renewed every minute)
  const viewing = !!(await redis.exists(`cam_view:${slug}`));
  const listening = [];   // the cameras and decks in a session, looked at together after the loop
  for (const cam of cams) {
    if (!cam.streamId) continue;
    // A session: a set in the connected calendar (when the camera follows it), or one started with
    // Create a session / Record now, until Stop
    const follow = cam.followCalendar !== false && !!win;
    const manual = await redis.exists(`cam_manual:${cam.streamId}`);
    // "Stop set": the set finished early, so nothing more is kept until the set's time is over
    const endedSet = follow && win.open && !manual ? await redis.get(`cam_ended:${cam.streamId}`) : null;
    // Only the set that was stopped (its start is kept; '1' from before that: any set)
    const ended = !!endedSet && (endedSet === '1' || Number(endedSet) === win.current?.start);
    const session = !!(((follow && win.open) || manual) && !ended);
    try {
      // Open while someone watches in Camera Control, or for a session; closed otherwise
      const want = session || viewing ? 'enabled' : 'disabled';
      if (await redis.get(stateKey(cam.streamId)) !== want) {
        await mux(auth, `/video/v1/live-streams/${encodeURIComponent(cam.streamId)}/${want === 'enabled' ? 'enable' : 'disable'}`, 'PUT');
        await redis.set(stateKey(cam.streamId), want);
        await liveStreamsChanged(redis, auth);   // Camera Control's screens see it open or close straight away
        changes.push(`${slug}/${cam.name}: ${want === 'enabled' ? 'live' : 'closed'}`);
      }
      const was = await inSession(redis, cam.streamId);
      // A session already recording when cameras first ran this way: kept whole, from its start
      const since = session && !was && !(await isManaged(redis, cam.streamId))
        ? (Number(await redis.get(`cam_manual:${cam.streamId}`)) || (win?.current ? win.current.start - BEFORE_MS : now)) : 0;
      if (session && !was) { await openSession(redis, auth, cam.streamId, since); changes.push(`${slug}/${cam.name}: session started${win?.current ? ' (' + win.current.artist + ')' : ''}`); }
      else if (!session && was) { await closeSession(redis, auth, cam.streamId); changes.push(`${slug}/${cam.name}: session ended`); }
      // A calendar session running for hours: ended at the next set change, before Mux's 12 hours end it mid-set.
      // Taken by one run only (the next minute's may start while this one waits); noted as done once it is
      else if (session && was && follow && !manual) {
        const at = splitBoundary(events, now, await broadcastStart(redis, cam.streamId));
        if (at && await redis.set(`cam_split_wait:${cam.streamId}`, String(at), { NX: true, EX: 100 })) splits.push({ cam, at });
      }
      // From now on, what this camera streams outside sessions isn't kept
      await redis.set(managedKey(cam.streamId), '1');
      // In a session: is its picture (or the decks' sound) really reaching the recording? (api/_stream-health.js)
      if (session) listening.push((async () => {
        let here = null; try { here = JSON.parse(await redis.get(`deck_here:${slug}:${cam.id}`) || 'null'); } catch {}
        await checkStream(redis, slug, auth, cam, here, now);
      })().catch(e => console.error('[camera-schedule] stream health', slug, cam.name, e.message)));
      else await redis.del(healthKey(cam.streamId));
    } catch (e) { console.error('[camera-schedule]', slug, cam.name, e.message); }
    // Wake or sleep, sent through the venue relay once each time it changes (tried again next minute
    // while the relay is offline)
    const ip = String(cam.ip || '').split(':')[0];
    if (cam.sleepBetween && (cam.kind || 'obsbot') === 'obsbot' && win && privateHost(ip)) {
      try {
        const due = win.open || (win.opensAt && win.opensAt - now <= WAKE_MS);
        const want = due || manual || viewing ? 'on' : 'standby';
        if (await redis.get(powerKey(cam.streamId)) !== want) {
          const seen = JSON.parse(await redis.get(seenKey(slug)) || 'null');
          if (seen && now - seen.at < 45000) {
            await redis.rPush(cmdsKey(slug), JSON.stringify({ ip, bytes: viscaFor({ type: 'power', on: want === 'on' }), hold: false, at: now }));
            await redis.lTrim(cmdsKey(slug), -50, -1);
            await redis.expire(cmdsKey(slug), 60);
            await redis.set(powerKey(cam.streamId), want, { EX: 7 * 86400 });
            changes.push(`${slug}/${cam.name}: ${want === 'on' ? 'woken' : 'asleep'}`);
          }
        }
      } catch (e) { console.error('[camera-schedule] power', slug, cam.name, e.message); }
    }
  }
  // Every camera of that set change cut at the same moment, the moment the set starts
  for (const at of new Set(splits.map(s => s.at))) listening.push((async () => {
    await new Promise(ok => setTimeout(ok, Math.max(0, at - Date.now())));
    const these = splits.filter(s => s.at === at);
    await Promise.all(these.map(async s => { await splitBroadcast(auth, s.cam.streamId); await redis.set(splitKey(s.cam.streamId), String(at), { EX: 2 * 86400 }); }));
    changes.push(`${slug}: long broadcast ended at a set change (${these.map(s => s.cam.name).join(', ')})`);
  })().catch(e => console.error('[camera-schedule] split', slug, e.message)));
  await Promise.all(listening);
}

  // Sessions filmed by several cameras (calendar sets and Create a session): once every camera's recording is
  // saved (10 min after the last one came in, at the latest an hour after), queue the auto edit on the
  // venue's Mac. An angle that comes in after an edit that isn't confirmed yet makes it again with that angle.
// Kept in 4K: a session whose 4K hasn't come within JOB_MS carries on with its 1080p (api/_keep4k.js)
async function stale4k(redis, slug, now) {
  for (const job of await jobsOf(redis, slug)) {
    if (now - (job.created || 0) < JOB_MS) continue;
    await release(redis, slug, job.id);
    const s = sessionOf(job.pt);
    if (s) await notePending(redis, slug, s.artist, s.date);
    console.log(`[keep4k] ${slug}: no 4K for ${job.id} within ${Math.round(JOB_MS / 3600e3)} h, its 1080p carries on`);
  }
}

async function editsOf(redis, slug, auth, now, changes) {
  const pending = await redis.hGetAll(pendingKey(slug));
  const due = Object.entries(pending || {}).map(([k, v]) => { try { return [k, JSON.parse(v)]; } catch { return null; } }).filter(x => x && now > x[1].end + 10 * 60e3);
  if (!due.length) return;
  try {
    const assets = await listAllAssets(auth);
    const expected = JSON.parse(await redis.get(`cameras:${slug}`) || '[]').filter(c => c.streamId && c.kind !== 'audio').length;
    for (const [key, p] of due) {
      const [artist, date] = key.split('|');
      const src = sessionSources(assets, artist, date);
      const waiting = assets.some(a => a.status === 'preparing' && String(a.passthrough || '').includes(`"artist":"${artist}"`));
      // A camera kept in 4K on the venue's Mac: the session waits for its 4K (api/_keep4k.js), up to JOB_MS
      let held = false; for (const c of src.cams) if (await waiting4k(redis, c.id)) { held = true; break; }
      if (held && now < p.end + JOB_MS) continue;
      // The cameras of this session's room (sessions in two rooms at once don't wait for each other's cameras)
      if ((src.cams.length < (Number(p.cams) || expected) || waiting) && now < p.end + 60 * 60e3) continue;   // more recordings still on their way
      if (src.edit?.accepted) { await redis.hDel(pendingKey(slug), key); continue; }   // confirmed by the client: left as it is
      // An edit is being made: waits for it, then makes it again with what came in meanwhile
      const jobId = await redis.get(`mc_session:${slug}:${artist}|${date}`);
      const job = jobId ? JSON.parse(await redis.hGet(`mc_jobs:${slug}`, jobId) || 'null') : null;
      if (job && ['queued', 'running'].includes(job.status) && now - (job.updatedAt || 0) < 10 * 60e3) continue;
      await redis.hDel(pendingKey(slug), key);
      if (src.cams.length < 2) {
        // Only one camera filmed it: no auto edit, so that camera's own clips and thumbnails
        console.log('[multicam] only', src.cams.length, 'camera for', slug, key);
        const one = src.cams[0] && assets.find(a => a.id === src.cams[0].id);
        if (one && one.status === 'ready') await cameraPipeline({ slug, auth, asset: one }, artist, date).catch(e => console.error('[camera-schedule] one camera clips', slug, key, e.message));
        continue;
      }
      // Already made with every recording there is now: nothing new to add
      const made = src.edit && assets.find(a => a.id === src.edit.id);
      const newest = Math.max(0, ...[...src.cams.map(c => c.id), src.audio?.id].filter(Boolean).map(id => Number(assets.find(a => a.id === id)?.created_at) || 0));
      if (made && Number(made.created_at) >= newest) continue;
      // A failed start is tried again next minute, up to 5 times (the set stays waiting meanwhile)
      const again = async why => {
        const tries = (p.tries || 0) + 1;
        if (tries <= 5) await redis.hSet(pendingKey(slug), key, JSON.stringify({ ...p, tries }));
        console.error('[multicam] start failed', slug, key, why, tries <= 5 ? '(tried again next minute)' : '(gave up after 5 tries)');
        if (tries > 5) await alertTeam(redis, { key: `edit:${slug}:${key}`, subject: `Auto edit not made: ${artist} at ${venueName(slug)}`,
          lines: [`The multi-camera edit of ${artist}'s set (${date}) failed to start 5 times: ${why}.`, 'Its recordings are kept. Check the venue\'s Mac is on with a™ open.'] });
      };
      let started;
      try { started = await startMulticam(redis, slug, auth, artist, date, src, { auto: true }); }
      catch (e) { await again(e.message); continue; }
      if (started.notOnPlan) { console.log('[multicam] not on this plan:', slug, key); continue; }
      if (started.error) await again(started.error);
      changes.push(`${slug}/${artist}: multi-camera edit ${started.error ? 'not started (' + started.error + ')' : 'queued'}`);
    }
  } catch (e) { console.error('[camera-schedule] multicam', slug, e.message); }
}

export default async function handler(req, res) {
  const began = Date.now();
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.CRON_SECRET;
  const ok = secret ? req.headers.authorization === `Bearer ${secret}` : !process.env.VERCEL && /vercel-cron/i.test(req.headers['user-agent'] || '');   // on Vercel: CRON_SECRET only
  if (!ok) return res.status(401).json({ error: 'Cron only' });

  const redis = redisClient();
  await redis.connect();
  const changes = [];
  // Accounts waiting for video storage take any that's ready (and get their "account is ready" email)
  await fillWaiting(redis).catch(e => console.error('[camera-schedule] ready storage', e.message));
  // Recordings made outside a session and never named, after their 7 days
  await sweepUnsaved(redis).catch(e => console.error('[camera-schedule] unsaved', e.message));
  try {
    const now = Date.now(), venues = getVenuesConfig(), busy = [];
    // Every client, a few at a time (api/_each-client.js), so a slow one never holds up the rest. A client with
    // no cameras and no session waiting for its edit costs two reads; one still running from last minute is left to it.
    const run = await eachClient(Object.keys(venues), async slug => {
      let cams;
      try { cams = JSON.parse(await redis.get(`cameras:${slug}`) || '[]'); } catch { cams = []; }
      if (!cams.length && !(await redis.exists(pendingKey(slug)))) return;
      const auth = getMuxAuthForVenue({ slug, ...venues[slug] });
      if (!auth) return;
      const ran = await withLock(redis, `cam_sched_lock:${slug}`, 115, async () => {
        if (cams.length) await camerasOf(redis, slug, auth, cams, now, changes);
        await stale4k(redis, slug, now).catch(e => console.error('[camera-schedule] 4K wait', slug, e.message));
        await editsOf(redis, slug, auth, now, changes);
      });
      if (!ran) busy.push(slug);
    }, { limit: 16, deadlineMs: 80e3, start: began });   // the function stops at 120 s
    const ms = Date.now() - now, clients = Object.keys(venues).length;
    // Every run is kept for a day (how long it took, who was left), so a job falling behind shows before it's felt
    await redis.set('cam_sched_run', JSON.stringify({ at: now, ms, clients, done: run.done, busy: busy.length, late: run.late.length, failed: run.failed.length }), { EX: 86400 }).catch(() => {});
    if (run.late.length) console.error('[camera-schedule] out of time:', run.late.length, 'of', clients, 'clients left for next minute', run.late.slice(0, 20).join(', '));
    if (busy.length) console.warn('[camera-schedule] still running from last minute:', busy.join(', '));
    if (changes.length) console.log('[camera-schedule]', changes.join(' | '));
    return res.status(200).json({ changes, ms, clients, late: run.late.length, busy: busy.length, failed: run.failed.length });
  } finally {
    await redis.quit().catch(() => {});
  }
}
