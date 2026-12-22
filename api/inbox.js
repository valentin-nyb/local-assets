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
//   POST { action: 'compose', to, subject, text, key }   a new email written here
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

//   POST { action: 'autoReply', thread }      the reply Resend's inbox agent drafted for this conversation
// AUTO REPLY is Resend's own agent (Resend → the inbox → Settings → Customize: its instructions, tone and Draft
// replies). It drafts a reply when an email arrives; nothing is written here. The button fetches that draft once it's
// there (it can take a moment after the email lands), or says why there is none.
async function autoReply(thread) {
  const [agent, list, drafts] = await Promise.all([rs('/agent'), rs('/threads/' + thread + '/emails?limit=100'), rs('/drafts?limit=100')]);
  const mine = (drafts.data || []).find(d => d.thread_id === thread);
  if (mine) return mine.id;
  const emails = list.data || [];
  const last = emails.filter(m => m.direction === 'inbound').slice(-1)[0];
  if (!last) throw Object.assign(new Error('There is no email here to reply to.'), { status: 400 });
  if (!String(agent.instructions || '').trim() || !(agent.actions || []).includes('draft_reply'))
    throw Object.assign(new Error('Resend\'s inbox agent isn\'t drafting replies. In Resend, open the inbox → Settings → Customize, write its instructions and turn on Draft replies.'), { status: 409 });
  // Just arrived: the agent may still be writing it
  if (Date.now() - new Date(last.received_at || last.created_at || 0).getTime() < 120e3)
    throw Object.assign(new Error('Resend\'s agent is still writing the reply. Try again in a moment.'), { status: 409 });
  throw Object.assign(new Error('Resend\'s agent didn\'t draft a reply to this email. It only drafts one when an email arrives and needs an answer. Write this one yourself.'), { status: 409 });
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
      // A new email written here (not a reply): made as a draft in the inbox and sent, so it shows in Sent and
      // the answer lands in the same conversation. Refused by Resend: the draft goes, nothing was sent.
      if (b.action === 'compose') {
        const to = String(b.to || '').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
        const subject = String(b.subject || '').trim().slice(0, 200), text = String(b.text || '').trim();
        if (!to.length) return res.status(400).json({ error: 'Who is it to?' });
        if (to.length > 10) return res.status(400).json({ error: 'Ten addresses at most.' });
        const bad = to.find(a => !/^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(a));
        if (bad) return res.status(400).json({ error: bad + ' isn\'t an email address.' });
        if (!subject) return res.status(400).json({ error: 'Add a subject.' });
        if (!text) return res.status(400).json({ error: 'Write the email first.' });
        const key = id(b.key);
        const draft = await rs('/drafts', { method: 'POST', body: { to, subject, text, html: toHtml(text) }, idem: key ? 'compose-draft-' + key : undefined });
        try {
          return res.json({ sent: (await rs('/drafts/' + draft.id + '/send', { method: 'POST', idem: 'send-' + draft.id })).id });
        } catch (e) {
          if (e.status) await rs('/drafts/' + draft.id, { method: 'DELETE' }).catch(() => {});
          throw e;
        }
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
