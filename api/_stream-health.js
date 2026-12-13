import { spawn } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import { muxUrl } from './_signing.js';
import { notify } from './_links.js';
import { maxVolume } from './_verticals.js';

// Is what each camera and the decks send really reaching the recording? (api/camera-schedule.js, every minute
// during a session). What Camera Control draws comes from the device's own look (on a Mac, a capture of its
// own), not from what's recorded: on 5 Dec a Mac kept sending silence (a capture that had stopped) while Camera
// Control still showed the music, and the set's HQ audio came out silent. So the live stream itself is read,
// its last seconds:
//   decks:   silent (the loudest moment under SILENT_DB)
//   cameras: black, or frozen (the same picture: a capture that stopped, or the colour bars of a lost signal)
//   both:    lost (arrived earlier in this session, then stopped arriving)
// A problem for ALERT_MS in a row: the account hears of it (the bell, the card in Camera Control, Rollbar), once
// until it's fixed, and again when it is. Kept per stream for the session (cleared when it ends).
const ALERT_MS = 3 * 60e3;   // longer than the 2 minutes a session opens before its set (nobody playing yet)
const SILENT_DB = -60;       // a set's loudest moment over a few seconds is far above this; true silence is about -91
const SECONDS = 6;
export const healthKey = streamId => `stream_health:${streamId}`;

// The picture of the last seconds of a live stream: 'black', 'frozen', null (fine), or undefined (couldn't tell).
// Black: nearly every pixel close to pure black (a dark room is still far from that). Frozen: no change at all
// for 5 s (a real camera always has some movement and grain).
function pictureProblem(url) {
  return new Promise(resolve => {
    const ff = spawn(ffmpegPath, ['-hide_banner', '-nostats', '-t', String(SECONDS), '-i', url, '-an', '-map', '0:v:0',
      '-vf', 'freezedetect=n=-60dB:d=5,blackdetect=d=5:pix_th=0.03:pic_th=0.98', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const kill = setTimeout(() => ff.kill('SIGKILL'), 45000);
    ff.stderr.on('data', d => { err = (err + d).slice(-20000); });
    ff.on('error', () => { clearTimeout(kill); resolve(undefined); });
    ff.on('close', code => {
      clearTimeout(kill);
      if (code !== 0) return resolve(undefined);
      resolve(/black_start:/.test(err) ? 'black' : /freeze_start:/.test(err) ? 'frozen' : null);
    });
  });
}

const WHAT = {
  silent: m => `has sent no sound to the recording for ${m} minutes. Check the mixer's cable and level, and restart a™ (or the iPad) the mixer is plugged into`,
  black: m => `has recorded a black picture for ${m} minutes. Check the lens, the camera's power and its cable`,
  frozen: m => `has recorded the same still picture for ${m} minutes: the camera's picture stopped. Restart a™, OBS or the camera sending it`,
  lost: m => `stopped reaching the recording ${m} minutes ago, in the middle of a session. Check the camera's network and power`,
};

export async function checkStream(redis, slug, auth, cam, here = null, now = Date.now()) {
  if (!cam?.streamId) return;
  const audio = cam.kind === 'audio';
  const st = JSON.parse(await redis.get(healthKey(cam.streamId)) || 'null') || {};
  let problem, from = 'stream';
  // Recorded on an iPad or phone that's there now (la-deckrec.js, la-camrec.js): kept there, uploaded after the set
  const onDevice = here && now - (Number(here.at) || 0) < 30e3;
  if (onDevice) {
    // A camera recording on its phone: nothing to read here, so fine (and an earlier alert is told it's fixed)
    problem = audio && here.level != null && Number(here.level) < SILENT_DB ? 'silent' : null; from = 'device';
  } else {
    const s = await fetch(`https://api.mux.com/video/v1/live-streams/${encodeURIComponent(cam.streamId)}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(8000) })
      .then(r => r.ok ? r.json() : null).then(j => j?.data || null).catch(() => null);
    if (!s) return;   // couldn't ask: changes nothing
    const pid = s.playback_ids?.[0]?.id;
    if (s.status !== 'active' || !pid) {
      // Never arrived in this session: a camera not used tonight, nothing to say. Arrived, then stopped: lost.
      // A slot last recording on its iPad or phone never streams: its heartbeat lapsing (Wi-Fi, the page in the
      // background) isn't a lost stream, the recording is safe on the device
      if (!st.seen || st.from === 'device') return;
      problem = 'lost';
    } else {
      const url = await muxUrl(redis, auth, `https://stream.mux.com/${pid}.m3u8`, 600);
      if (audio) {
        let db = await maxVolume(url, SECONDS);
        if (db === -Infinity) db = -120;
        problem = db == null || !Number.isFinite(db) ? undefined : db < SILENT_DB ? 'silent' : null;
      } else problem = await pictureProblem(url);
      if (problem === undefined) { await redis.set(healthKey(cam.streamId), JSON.stringify({ ...st, seen: true }), { EX: 3600 }); return; }   // couldn't tell
    }
  }
  const same = problem && st.problem === problem;
  const next = { at: now, from, problem, since: problem ? (same ? st.since : now) : null, alerted: !!(same && st.alerted), seen: true };
  const name = cam.name || (audio ? 'Decks' : 'Camera');
  if (problem && !next.alerted && now - next.since >= ALERT_MS) {
    next.alerted = true;
    const mins = Math.round((now - next.since) / 60e3);
    console.error('[stream-health]', problem, 'in a session', slug, name, mins + ' min', from);
    await notify(redis, slug, { who: name, kind: 'venue', pic: [slug, 'venue'], what: WHAT[problem](mins), href: '/camera' });
    // …and the team, so a venue that doesn't look at its bell mid-set still gets a call
    const { alertTeam } = await import('./_alerts.js');
    const { getVenuesConfig } = await import('./_venues.js');
    const venue = getVenuesConfig()[slug]?.name || slug;
    await alertTeam(redis, { key: `cam:${cam.streamId}:${problem}`, everyMs: 3 * 3600e3, href: '/camera',
      subject: `${name} ${{ silent: 'silent', black: 'black', frozen: 'frozen', lost: 'dropped' }[problem]} at ${venue}, in a session`,
      lines: [`${venue}: ${name} ${WHAT[problem](mins)}.`, 'The venue was told in its bell and Camera Control.'] });
  } else if (st.alerted && !problem) {
    console.log('[stream-health] fixed', slug, name, st.problem);
    await notify(redis, slug, { who: name, kind: 'venue', pic: [slug, 'venue'], what: audio ? 'sound is reaching the recording again' : 'picture is reaching the recording again', href: '/camera' });
  }
  await redis.set(healthKey(cam.streamId), JSON.stringify(next), { EX: 3600 });
}
