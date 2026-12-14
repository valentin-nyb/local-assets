import './_report.js';   // errors go to Rollbar
import { redisClient } from './_redis.js';
import { readRegistryRaw } from './_venues.js';
import { poolSize } from './_mux-pool.js';
import { alertTeam } from './_alerts.js';

// Every 10 minutes (vercel.json): what keeps the platform running by itself, checked, and the team emailed when
// something needs a person (api/_alerts.js, once per problem, not every 10 minutes).
//   · the every-minute camera job ran lately, in time, and reached every client (api/camera-schedule.js)
//   · ready video storage for sign-ups isn't running out, and no sign-up is left waiting for it (api/_mux-pool.js)
//   · last night's database backup was made (api/backup-redis.js)
const POOL_LOW = () => Number(process.env.POOL_LOW) || 5;

export async function checks(redis, now = Date.now()) {
  const found = [];
  // The camera job: cameras open and close for sets only while it runs
  const run = JSON.parse(await redis.get('cam_sched_run') || 'null');
  if (!run || now - run.at > 5 * 60e3) {
    found.push({ key: 'camjob:stopped', everyMs: 3600e3, subject: 'The camera job has stopped',
      lines: [`It last ran ${run ? Math.round((now - run.at) / 60e3) + ' minutes ago' : 'more than a day ago'}. While it's stopped, cameras don't open or close for sets and nothing is recorded.`, 'Check Vercel → the project → Cron Jobs and the logs of /api/camera-schedule.'] });
  } else if (run.late) {
    found.push({ key: 'camjob:behind', everyMs: 3 * 3600e3, subject: 'The camera job is falling behind',
      lines: [`Its last run reached ${run.done} of ${run.clients} clients in ${Math.round(run.ms / 1000)} s; ${run.late} were left for the next minute, so their cameras can open or close a minute late.`, 'With this many clients the job needs splitting across more runs: ask for it to be done.'] });
  } else if (run.ms > 45e3) {
    found.push({ key: 'camjob:slow', everyMs: 24 * 3600e3, subject: 'The camera job is getting slow',
      lines: [`Its last run took ${Math.round(run.ms / 1000)} s of its minute for ${run.clients} clients. Nothing is late yet.`] });
  }
  if (run?.failed) found.push({ key: 'camjob:failed', everyMs: 6 * 3600e3, subject: 'The camera job failed for some clients',
    lines: [`${run.failed} client(s) failed in its last run. The logs of /api/camera-schedule say which and why.`] });

  // Ready video storage: every sign-up takes one
  const [ready, reg, deleted] = await Promise.all([poolSize(redis), readRegistryRaw(redis), redis.sMembers('la_deleted').catch(() => [])]);
  const gone = new Set(deleted || []);
  const waiting = Object.entries(reg).filter(([slug, v]) => v.status === 'pending' && !gone.has(slug)).map(([slug, v]) => v.name || slug);
  if (waiting.length && !ready) {
    found.push({ key: 'pool:empty', everyMs: 2 * 3600e3, subject: `${waiting.length} sign-up${waiting.length > 1 ? 's' : ''} waiting for video storage`, href: '/accounts',
      lines: [`No ready video storage is left, so ${waiting.slice(0, 10).join(', ')}${waiting.length > 10 ? ' and others' : ''} can't use their account yet.`, 'Add environments in Accounts → Ready video storage: they get them straight away, with their "account is ready" email.'] });
  } else if (ready < POOL_LOW()) {
    found.push({ key: 'pool:low', everyMs: 24 * 3600e3, subject: 'Ready video storage running low', href: '/accounts',
      lines: [`${ready} ready environment${ready === 1 ? '' : 's'} left for new sign-ups (alert below ${POOL_LOW()}).`, 'Add more in Accounts → Ready video storage before they run out.'] });
  }

  // Last night's backup (02:30 UTC)
  const backup = Number(await redis.get('backup_last').catch(() => null)) || 0;
  if (backup && now - backup > 36 * 3600e3) {
    found.push({ key: 'backup:missing', everyMs: 24 * 3600e3, subject: 'No database backup since ' + new Date(backup).toISOString().slice(0, 10),
      lines: ['The nightly backup hasn\'t been made for over a day. Check the logs of /api/backup-redis.'] });
  }
  return found;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  // ?status=1, for the nightly live check (.github/workflows/live-check.yml): only whether the camera job and the
  // backup are on time, nothing about any client
  if (req.query?.status) {
    const redis = redisClient();
    try {
      await redis.connect();
      const [run, backup] = await Promise.all([redis.get('cam_sched_run'), redis.get('backup_last')]);
      const at = JSON.parse(run || 'null')?.at || 0;
      return res.status(200).json({ cameraJob: Date.now() - at < 5 * 60e3, backup: Date.now() - (Number(backup) || 0) < 36 * 3600e3 });
    } catch { return res.status(503).json({ error: 'Database unreachable' }); }
    finally { await redis.quit().catch(() => {}); }
  }
  const secret = process.env.CRON_SECRET;
  const ok = secret ? req.headers.authorization === `Bearer ${secret}` : !process.env.VERCEL && /vercel-cron/i.test(req.headers['user-agent'] || '');   // on Vercel: CRON_SECRET only
  if (!ok) return res.status(401).json({ error: 'Cron only' });
  const redis = redisClient();
  try {
    await redis.connect();
    const found = await checks(redis);
    const sent = [];
    for (const a of found) if (await alertTeam(redis, a)) sent.push(a.key);
    return res.status(200).json({ ok: true, found: found.map(a => a.key), sent });
  } catch (e) {
    console.error('[watchdog]', e.message);
    return res.status(500).json({ error: 'Check failed' });
  } finally { await redis.quit().catch(() => {}); }
}
