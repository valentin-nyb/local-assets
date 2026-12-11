import './_report.js';   // errors go to Rollbar
import { getWebSessionAuth, isAdminVenue } from './_venues.js';
import { mailError } from './_emails.js';

// Admin only (local / assets): the Resend inbox (info@local-assets.com) in the side menu's Inbox.
// The inbox's agent writes its replies as drafts; nothing goes out until one is sent from here (or Resend).
//   GET  ?view=count                         unread threads and drafts waiting, for the menu badge
//   GET  ?folder=inbox|alerts|archive|sent|spam|trash[&after=id]   the threads in a folder, newest first (inbox: with the sent ones)
//   GET  ?thread=id                          its emails and its drafts (marks it read)
//   POST { action: 'send', draft }           a draft goes out
//   POST { action: 'discard', draft }        a draft is thrown away
//   POST { action: 'editDraft', draft, text } a draft's words changed before sending
//   POST { action: 'reply', thread, email, text }   a reply written here
//   POST { action: 'move', thread, folder }  to inbox, archive, spam or trash
//   POST { action: 'read', thread, read }    marked read or unread

const INBOX = () => (process.env.LA_INBOX || 'info@local-assets.com').trim();
const FOLDERS = ['inbox', 'archive', 'sent', 'spam', 'trash'];
const admins = () => (process.env.BILLING_ADMINS || 'info@local-assets.com').split(/[\s,]+/).map(s => s.toLowerCase()).filter(Boolean);
// Alerts: emails from our monitoring (Rollbar errors, Checkly uptime) get the Alerts label in Resend and leave the
// Inbox for the Alerts tab, so clients' emails aren't buried under them. Done whenever the inbox is looked at.
const ALERT_FROM = /@([\w-]+\.)*(rollbar\.com|checklyhq\.com)>?\s*$/i;
const ALERTS = 'Alerts';
let alertsLabel = null;
const id = v => /^[\w-]{1,80}$/.test(String(v || '')) ? String(v) : null;

async function rs(path, { method = 'GET', body, idem } = {}) {
  const key = (process.env.LA_RESEND_API_KEY || process.env.RESEND_API_KEY || '').trim();
  if (!key) throw new Error('Email is not set up (LA_RESEND_API_KEY)');
  const headers = { Authorization: 'Bearer ' + key, 'User-Agent': 'local-assets' };
  if (body) headers['Content-Type'] = 'application/json';
  if (idem) headers['Idempotency-Key'] = idem;
  let r;
  // Resend takes 10 requests a second: a "too many" answer waits as it asks (or half a second) and tries again, twice
  for (let tries = 0; ; tries++) {
    r = await fetch('https://api.resend.com/inboxes/' + encodeURIComponent(INBOX()) + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    if (r.status !== 429 || tries >= 2) break;
    await new Promise(ok => setTimeout(ok, Math.min(3000, (Number(r.headers.get('retry-after')) || 0.5) * 1000)));
  }
  const d = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.message || d.error || ('Resend answered ' + r.status)), { status: r.status });
  return d;
}

async function alertsLabelId() {
  if (alertsLabel) return alertsLabel;
  const list = await rs('/labels');
  const found = (list.data || []).find(l => String(l.name).toLowerCase() === ALERTS.toLowerCase());
  alertsLabel = found ? found.id : (await rs('/labels', { method: 'POST', body: { name: ALERTS, color: '#FF5C5C' } })).id;
  return alertsLabel;
}

// Alert emails still in the Inbox (and not labelled yet: one moved back by hand stays) → Alerts label + archive
// One sort at a time, at most every 20 seconds: every page call asked for it, and together they went over Resend's limit
let sorting = null, sortedAt = 0;
function sortAlerts() {
  if (sorting) return sorting;
  if (Date.now() - sortedAt < 20000) return Promise.resolve(0);
  sorting = sortAlertsNow().finally(() => { sortedAt = Date.now(); sorting = null; });
  return sorting;
}
async function sortAlertsNow() {
  const list = await rs('/threads?folders=inbox&limit=100');
  const found = (list.data || []).filter(t => ALERT_FROM.test(String(t.from || '')) && !(t.labels || []).some(l => String(l.name).toLowerCase() === ALERTS.toLowerCase()));
  if (!found.length) return 0;
  const label = await alertsLabelId();
  // One at a time: Resend takes 10 requests a second, and a burst of alerts all at once went over it and stayed in the Inbox
  for (const t of found) {
    await rs('/threads/' + t.id + '/labels', { method: 'POST', body: { labels: [label] } });
    await rs('/threads/' + t.id, { method: 'PATCH', body: { folder: 'archive' } });
  }
  return found.length;
}

//   POST { action: 'autoReply', thread }      a reply drafted now with the agent's own settings in Resend
//                                             (its instructions and tone): saved as a draft, nothing is sent
const TONES = {
  concise_professional: 'concise and professional', concise_casual: 'concise and casual',
  expanded_professional: 'detailed and professional', expanded_casual: 'detailed and casual',
};
const plainOf = h => String(h || '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim();

// Resend's agent only runs when an email arrives (no way to ask it again), so AUTO REPLY writes the reply here
// with the same instructions and tone set for it in Resend, and saves it to the thread as Resend's own draft
async function autoReply(thread) {
  const [agent, list] = await Promise.all([rs('/agent'), rs('/threads/' + thread + '/emails?limit=100')]);
  const emails = list.data || [];
  const last = emails.filter(m => m.direction === 'inbound').slice(-1)[0];
  if (!last) throw Object.assign(new Error('There is no email here to reply to.'), { status: 400 });
  const convo = emails.slice(-8).map(m => (m.direction === 'outbound' ? 'FROM US (' + INBOX() + ')' : 'FROM ' + m.from) + ' · ' + m.received_at
    + (m.subject ? '\nSubject: ' + m.subject : '') + '\n\n' + (m.text || plainOf(m.html)).slice(0, 6000)).join('\n\n-----\n\n');
  const system = 'You write email replies for the inbox ' + INBOX() + ' (local / assets™). Write only the body of the reply to the last email '
    + 'from them, as plain text: no subject line, no quoted earlier emails, no placeholders in brackets. Never promise anything the emails '
    + 'and instructions don\'t support.' + (agent.tone && TONES[agent.tone] ? ' Tone: ' + TONES[agent.tone] + '.' : '')
    + (agent.instructions ? '\n\nThe inbox owner\'s instructions:\n' + agent.instructions : '');
  const token = (process.env.AI_GATEWAY_API_KEY || '').trim() || await import('@vercel/functions/oidc').then(m => m.getVercelOidcToken()).catch(() => '');
  if (!token) throw Object.assign(new Error('AUTO REPLY needs Vercel\'s AI Gateway: it isn\'t reachable from here.'), { status: 503 });
  const r = await fetch('https://ai-gateway.vercel.sh/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ model: 'anthropic/claude-sonnet-5.5', max_tokens: 1200, messages: [{ role: 'system', content: system }, { role: 'user', content: convo }] }),
  });
  const d = await r.json().catch(() => ({}));
  const text = String(d.choices?.[0]?.message?.content || '').trim();
  if (r.status === 403 && /credit|free tier/i.test(JSON.stringify(d))) throw Object.assign(new Error('AUTO REPLY needs AI Gateway credit in Vercel (Vercel → AI Gateway → Top up).'), { status: 503 });
  if (!r.ok || !text) { console.error('[inbox] auto reply failed', r.status, JSON.stringify(d).slice(0, 300)); throw Object.assign(new Error('The reply couldn\'t be written just now. Try again in a minute.'), { status: 502 }); }
  return (await rs('/drafts', { method: 'POST', body: { thread_id: thread, reply_to_email_id: last.id, text, html: toHtml(text) } })).id;
}
const toHtml = t => String(t).split(/\n{2,}/).map(p => '<p>' + p.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/\n/g, '<br>') + '</p>').join('');

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const session = getWebSessionAuth(req);
  if (!session?.email || !admins().includes(String(session.email).toLowerCase()) || !isAdminVenue(session.venue)) {
    return res.status(403).json({ error: 'Only local / assets™ can open the inbox. Switch to the local / assets™ account first.' });
  }
  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.view === 'count') {
        await sortAlerts().catch(e => console.error('[inbox] sorting alerts failed:', e.message));
        // Unread per tab: the mailbox's own count also has the alerts in it, which belong to Alerts only
        const [box, inbox, alerts] = await Promise.all([rs(''), rs('/threads?folders=inbox&limit=100'),
          alertsLabelId().then(l => rs('/threads?labels=' + l + '&folders=inbox,archive&limit=100'))]);
        const unread = (inbox.data || []).filter(t => !t.read && !ALERT_FROM.test(String(t.from || ''))).length;
        const alertsUnread = (alerts.data || []).filter(t => !t.read).length;
        return res.json({ unread, alerts: alertsUnread, drafts: box.drafts || 0, address: box.email_address || INBOX() });
      }
      if (q.thread) {
        const t = id(q.thread); if (!t) return res.status(400).json({ error: 'Which conversation?' });
        const [thread, emails, drafts] = await Promise.all([rs('/threads/' + t), rs('/threads/' + t + '/emails'), rs('/drafts?limit=100')]);
        const mine = await Promise.all((drafts.data || []).filter(d => d.thread_id === t).map(d => rs('/drafts/' + d.id)));
        if (!thread.read) rs('/threads/' + t, { method: 'PATCH', body: { read: true } }).catch(() => {});
        return res.json({ thread, emails: emails.data || [], drafts: mine });
      }
      const after = id(q.after);
      if (!after && (q.folder === 'alerts' || !q.folder || q.folder === 'inbox')) await sortAlerts().catch(e => console.error('[inbox] sorting alerts failed:', e.message));
      if (q.folder === 'alerts') {
        const list = await rs('/threads?labels=' + await alertsLabelId() + '&folders=inbox,archive&limit=50' + (after ? '&after=' + after : ''));
        return res.json({ folder: 'alerts', threads: list.data || [], more: !!list.has_more });
      }
      const folder = FOLDERS.includes(q.folder) ? q.folder : 'inbox';
      const list = await rs('/threads?folders=' + (folder === 'inbox' ? 'inbox,sent' : folder) + '&limit=50' + (after ? '&after=' + after : ''));
      // Alert emails only ever show under Alerts, even ones not sorted yet
      return res.json({ folder, threads: (list.data || []).filter(t => !ALERT_FROM.test(String(t.from || ''))), more: !!list.has_more });
    }

    if (req.method === 'POST') {
      const b = req.body || {};
      const draft = id(b.draft), thread = id(b.thread);
      if (b.action === 'send' && draft) return res.json({ sent: (await rs('/drafts/' + draft + '/send', { method: 'POST', idem: 'send-' + draft })).id });
      if (b.action === 'discard' && draft) { await rs('/drafts/' + draft, { method: 'DELETE' }); return res.json({ ok: true }); }
      if (b.action === 'editDraft' && draft) {
        const text = String(b.text || '').trim(); if (!text) return res.status(400).json({ error: 'The reply is empty.' });
        return res.json({ draft: await rs('/drafts/' + draft, { method: 'PATCH', body: { text, html: toHtml(text) } }) });
      }
      if (b.action === 'reply' && thread && id(b.email)) {
        const text = String(b.text || '').trim(); if (!text) return res.status(400).json({ error: 'Write the reply first.' });
        return res.json({ sent: (await rs('/threads/' + thread + '/emails/' + id(b.email) + '/reply', { method: 'POST', body: { text, html: toHtml(text) }, idem: b.key && id(b.key) ? 'reply-' + b.key : undefined })).id });
      }
      if (b.action === 'autoReply' && thread) return res.json({ draft: await autoReply(thread) });
      if (b.action === 'move' && thread && FOLDERS.includes(b.folder) && b.folder !== 'sent') { await rs('/threads/' + thread, { method: 'PATCH', body: { folder: b.folder } }); return res.json({ ok: true }); }
      if (b.action === 'readAll' && b.folder === 'alerts') {
        const list = await rs('/threads?labels=' + await alertsLabelId() + '&folders=inbox,archive&limit=100');
        const unread = (list.data || []).filter(t => !t.read);
        for (const t of unread) await rs('/threads/' + t.id, { method: 'PATCH', body: { read: true } });
        return res.json({ ok: true, marked: unread.length });
      }
      if (b.action === 'read' && thread) { await rs('/threads/' + thread, { method: 'PATCH', body: { read: !!b.read } }); return res.json({ ok: true }); }
      return res.status(400).json({ error: 'Unknown action' });
    }
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    const msg = e.status === 401 || e.status === 403 ? 'The Resend key saved in Vercel (LA_RESEND_API_KEY) can\'t open inboxes: it needs Full access.' : e.status === 404 ? 'Resend has no inbox called ' + INBOX() + '.' : mailError(e);
    return res.status(e.status && e.status < 500 ? 502 : 500).json({ error: msg });
  }
}
