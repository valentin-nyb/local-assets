// Keep in 4K (a camera on the venue's Mac, api/cameras.js keep4k): the live stream goes out in 1080p for everyone
// watching, while a™ on that Mac keeps the camera's own 4K picture (electron-app/this-mac.js). When the live
// recording has become sessions (api/_camera-recording.js), each session of that camera waits for its 4K:
//   - a job per session (its wall-clock window and its tags) that the Mac picks up (api/mac-4k.js), cuts from
//     what it kept and uploads with the same tags;
//   - meanwhile the 1080p session makes no clips, thumbnails or auto edit (its HQ audio is made as before: the
//     sound is the same);
//   - when the 4K is ready (api/mux-webhook.js) it takes the 1080p session's place: that one recording is deleted
//     and the session carries on from the 4K (clips, thumbnails, the auto edit).
// If no 4K comes (the Mac off, a camera that doesn't send 4K, an upload that failed), the 1080p session carries on
// as it is: straight away when the Mac says it has nothing, at the latest after JOB_MS. Nothing is ever lost.

export const JOB_MS = 26 * 3600e3;                     // the longest a session waits for its 4K
const jobsKey = slug => `k4_jobs:${slug}`;               // hash: 1080p session asset id → job
export const waitKey = id => `k4_wait:${id}`;            // set while that session waits for its 4K
export const upKey = uploadId => `k4_up:${uploadId}`;    // a 4K upload → { slug, replaces }

export async function addJob(redis, slug, job) {
  if (!slug || !job?.id || !job.slot || !(job.to > job.from)) return;
  await redis.hSet(jobsKey(slug), job.id, JSON.stringify({ ...job, created: Date.now() }));
  await redis.set(waitKey(job.id), '1', { EX: Math.ceil(JOB_MS / 1000) + 3600 });
}

export async function jobsOf(redis, slug) {
  const all = await redis.hGetAll(jobsKey(slug)).catch(() => ({}));
  return Object.values(all || {}).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
}

export async function jobOf(redis, slug, id) {
  try { return JSON.parse(await redis.hGet(jobsKey(slug), String(id)) || 'null'); } catch { return null; }
}

export async function updateJob(redis, slug, job) {
  if (await redis.hExists(jobsKey(slug), job.id)) await redis.hSet(jobsKey(slug), job.id, JSON.stringify(job));
}

export const waiting = (redis, id) => redis.exists(waitKey(id)).then(n => n > 0).catch(() => false);

// The session stops waiting (its 4K came, or won't): returns the job it had
export async function release(redis, slug, id) {
  const job = await jobOf(redis, slug, id);
  await redis.hDel(jobsKey(slug), String(id));
  await redis.del(waitKey(id));
  return job;
}

// The session's artist and date, from its tags (for the auto edit's queue)
export function sessionOf(passthrough) {
  try { const o = JSON.parse(String(passthrough || '')); return o && o.artist && o.date ? { artist: String(o.artist), date: String(o.date) } : null; } catch { return null; }
}
