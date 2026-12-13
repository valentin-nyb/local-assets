import { mailFrom } from './_emails.js';

// Alerts to the local / assets team (ALERTS_EMAIL, else info@local-assets.com): something a client would otherwise
// have to tell us about. Each one is sent once per `everyMs` for the same key (a camera stuck all night is one email,
// not one a minute), also goes to Rollbar, and the last 200 are kept (team_alerts) for the admin.
//   key      what the alert is about, e.g. 'cam:<stream id>:black' or 'pool:low'
//   subject  one line, e.g. 'Camera black at EXAMPLE VENUE'
//   lines    what happened and what to do, one sentence each
const SITE = 'https://local-assets.com';
export const ALERTS_KEY = 'team_alerts';
const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export async function alertTeam(redis, { key, subject, lines = [], everyMs = 6 * 3600e3, href = '' }) {
  try {
    if (!(await redis.set('alert_sent:' + key, String(Date.now()), { NX: true, PX: Math.max(60e3, everyMs) }))) return false;
    console.error('[alert]', subject, '|', lines.join(' '));
    await redis.lPush(ALERTS_KEY, JSON.stringify({ at: Date.now(), key, subject, lines })).catch(() => {});
    await redis.lTrim(ALERTS_KEY, 0, 199).catch(() => {});
    const apiKey = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
    if (!apiKey) return true;
    const { Resend } = await import('resend');
    const link = href ? (href.startsWith('http') ? href : SITE + href) : '';
    const r = await new Resend(apiKey).emails.send({
      from: mailFrom(),
      to: (process.env.ALERTS_EMAIL || process.env.ORDERS_EMAIL || 'info@local-assets.com').split(/[\s,;]+/).filter(Boolean),
      subject: 'Alert: ' + subject,
      text: [...lines, ...(link ? ['', link] : [])].join('\n'),
      html: `<div style="font-family:monospace;font-size:13px;line-height:1.6">${lines.map(l => `<p>${esc(l)}</p>`).join('')}${link ? `<p><a href="${esc(link)}">${esc(link)}</a></p>` : ''}</div>`,
    });
    if (r?.error) console.error('[alert] email', r.error?.message || r.error);
    return true;
  } catch (e) { console.error('[alert] failed', key, e.message); return false; }
}
