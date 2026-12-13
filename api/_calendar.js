import ical from 'node-ical';
import crypto from 'crypto';

// Each venue's own calendar of sets (an iCal link from Google Calendar or Apple Calendar),
// saved from the Camera page. Every event is one set: the title is the artist,
// start and end are the exact minutes the recording is cut at.

export const calendarKey = slug => `calendar_url:${slug}`;

// Google Calendar share/embed links (…?cid=… or …/embed?src=…) → the calendar's iCal address
function googleIcal(u) {
  if (u.hostname !== 'calendar.google.com' || /\.ics$/i.test(u.pathname)) return null;
  let id = u.searchParams.get('src');
  const cid = u.searchParams.get('cid');
  if (!id && cid) {
    try { const d = Buffer.from(cid.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); id = /^[\w.+-]+@[\w.-]+$/.test(d) ? d : cid; } catch { id = cid; }
  }
  if (!id || !/@/.test(id)) return null;
  return `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`;
}

// Accepts webcal:// and https:// iCal links; returns the https URL or null
export function cleanCalendarUrl(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  if (/^webcal:\/\//i.test(s)) s = 'https://' + s.slice(9);
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return null;
    return googleIcal(u) || u.toString();
  } catch { return null; }
}

// "Artist Name @ Venue Name" or "Artist Name - Main room" → "ARTIST NAME"
export function artistFromTitle(title) {
  return String(title || '').split(/\s+(?:@|–|—|-|\|)\s+/)[0].replace(/[<>]/g, '').trim().toUpperCase().slice(0, 60);
}

// The artist chosen for an event (its details on the Calendar page, kept by its start and calendar name) names
// the set everywhere: a calendar shared as free/busy only calls every event "Busy". Each event keeps its key.
export async function withEventArtists(redis, slug, events) {
  if (!events.length) return events;
  const [links, names] = await Promise.all([redis.hGetAll(`event_artist:${slug}`), redis.hGetAll(`brand_owner_names:${slug}`)]).catch(() => [{}, {}]);
  if (!links || !Object.keys(links).length) return events;
  return events.map(ev => {
    const key = `${ev.start}|${String(ev.artist || ev.title || '').toUpperCase().trim()}`, owner = links[key];
    if (!owner) return ev;
    const name = String((names || {})[owner] || owner.replace(/^artist-/, '').replace(/-/g, ' ')).replace(/[<>]/g, '').trim();
    return { ...ev, key, artist: name.toUpperCase().slice(0, 120), title: name, calendarTitle: ev.title };
  });
}

// Events overlapping [fromMs, toMs], sorted by start, as { artist, title, start, end } (ms)
export async function venueEvents(redis, slug, fromMs, toMs) {
  const url = await redis.get(calendarKey(slug));
  if (!url) return [];
  return withEventArtists(redis, slug, await fetchEvents(url, fromMs, toMs, redis));
}

// Calendars read lately, parsed, by link and when they were downloaded (this running copy only; at most 1,000)
const parsedCopies = new Map();
const downloading = new Map();   // calendar downloads under way, by link
function keepParsed(k, at, parsed) {
  parsedCopies.delete(k); parsedCopies.set(k, { at, parsed });
  if (parsedCopies.size > 1000) parsedCopies.delete(parsedCopies.keys().next().value);
  return parsed;
}

// Downloads and parses the calendar; throws when the link isn't a calendar.
// reuseMs (the every-minute camera job): a copy downloaded less than that long ago is used as it is, so 500 clients
// aren't 500 downloads a minute. A new link has no copy, so it's downloaded straight away.
export async function readCalendar(url, redis = null, { reuseMs = 0 } = {}) {
  url = cleanCalendarUrl(url) || url;   // links saved before Google share links were converted
  // With redis: the last calendar read is kept, and used when the link can't be read for a moment (Google slow
  // or down), so a set still opens the cameras and its recording is still kept and named
  if (redis) {
    const k = 'cal_copy:' + crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);
    if (reuseMs) {
      // When it was last downloaded is one tiny read; the calendar itself only when this copy of the site hasn't it
      const at = Number(await redis.get(k + ':at').catch(() => null)) || 0;
      if (at && Date.now() - at < reuseMs) {
        const mine = parsedCopies.get(k);
        if (mine && mine.at === at) return mine.parsed;
        const copy = await redis.get(k).catch(() => null);
        if (copy) return keepParsed(k, at, ical.sync.parseICS(copy));
      }
    }
    // A blip (network error, timeout, Google 5xx) is tried again once, briefly, before the copy is used; a wrong
    // or private link (4xx, a web page) isn't: trying again wouldn't change the answer
    const blip = e => e.name === 'TypeError' || e.name === 'TimeoutError' || e.name === 'AbortError' || /answered 5\d\d/.test(e.message);
    // Several screens asking at the same moment share one download (this running copy)
    const read = () => {
      let p = downloading.get(k);
      if (!p) {
        p = calendarText(url).catch(async e => { if (!blip(e)) throw e; await new Promise(r => setTimeout(r, 1500)); return calendarText(url, 6000); }).finally(() => downloading.delete(k));
        downloading.set(k, p);
      }
      return p;
    };
    try {
      const text = await read(), at = Date.now(), parsed = ical.sync.parseICS(text);
      if (text.length < 4e6) { await redis.multi().set(k, text, { EX: 7 * 86400 }).set(k + ':at', String(at), { EX: 7 * 86400 }).exec().catch(() => {}); keepParsed(k, at, parsed); }
      return parsed;
    }
    catch (e) {
      const [copy, at] = await Promise.all([redis.get(k), redis.get(k + ':at')]).catch(() => [null, null]);
      if (!copy) throw e;
      // Reported (Rollbar) only once the link has been unreadable for over an hour, and then once an hour
      const stale = !Number(at) || Date.now() - Number(at) > 3600e3;
      if (stale && await redis.set(k + ':told', '1', { NX: true, EX: 3600 }).catch(() => null)) console.error('[calendar] link unreadable for over an hour, using the last copy:', e.message);
      else console.warn('[calendar] link unreadable, using the last copy:', e.message);
      return ical.sync.parseICS(copy);
    }
  }
  return ical.sync.parseICS(await calendarText(url));
}

async function calendarText(url, ms = 15000) {
  const r = await fetch(url, { headers: { Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.8', 'User-Agent': 'Mozilla/5.0 (compatible; local-assets-calendar/1.0; +https://local-assets.com)' }, redirect: 'follow', cache: 'no-store', signal: AbortSignal.timeout(ms) });
  if (!r.ok) {
    if (/calendar\.google\.com/.test(url) && (r.status === 404 || r.status === 403))
      throw new Error('Google Calendar won\'t share this calendar from that link (it isn\'t public). In Google Calendar open Settings, choose the calendar, and copy "Secret address in iCal format".');
    throw new Error(`The calendar link answered ${r.status}. Check the link is still shared.`);
  }
  const text = await r.text();
  if (!/BEGIN:VCALENDAR/i.test(text)) {
    // What came back instead, without the secret parts of the link
    const shape = u => { try { const x = new URL(u); return x.hostname + x.pathname.replace(/[^/]{12,}/g, '…') + (x.search ? ' ?' + [...x.searchParams.keys()].join('&') : ''); } catch { return '?'; } };
    console.error('[calendar] not iCal:', shape(url), '→', r.status, r.headers.get('content-type'), shape(r.url), JSON.stringify(text.slice(0, 160).replace(/\s+/g, ' ')));
    if (/calendar\.google\.com/.test(url)) throw new Error('This Google Calendar link opens the calendar page, not its iCal file. In Google Calendar open Settings, choose the calendar, and copy "Secret address in iCal format".');
    if (/icloud\.com/.test(url)) throw new Error('This iCloud link opens the calendar page. In the Calendar app, share the calendar as Public Calendar and copy the webcal:// link.');
    throw new Error('This link opens a web page, not an iCal calendar file (.ics).');
  }
  return text;
}

// SUMMARY;LANGUAGE=en:… arrives as { params, val }
const textOf = v => (v && typeof v === 'object' ? v.val : v) || '';

export function eventsBetween(data, fromMs, toMs) {
  const out = [];
  const from = new Date(fromMs), to = new Date(toMs);
  for (const ev of Object.values(data)) {
    if (!ev || ev.type !== 'VEVENT' || !ev.start || ev.status === 'CANCELLED') continue;
    const artist = artistFromTitle(textOf(ev.summary));
    if (!artist) continue;
    // Each occurrence in the window: repeating events, moved and removed dates included
    let list;
    try { list = ical.expandRecurringEvent(ev, { from, to, expandOngoing: true }); }
    catch { continue; }
    for (const it of list) {
      const start = new Date(it.start).getTime();
      let end = it.end ? new Date(it.end).getTime() : start + 3600e3;
      if (!(end > start)) end = start + 3600e3;
      if (end <= fromMs || start >= toMs) continue;
      // Where the set is: the event's location (first part, before the street address), else what follows "@" in the title
      const loc = String(textOf(ev.location) || '').split(',')[0].trim();
      const at = (String(textOf(it.summary) || '').split(/\s+@\s+/)[1] || '').trim();
      out.push({ artist: artistFromTitle(textOf(it.summary)) || artist, title: String(textOf(it.summary)), location: String(textOf(ev.location)) || null, venue: (loc || at).slice(0, 60) || null, start, end, allDay: !!it.isFullDay });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export async function fetchEvents(url, fromMs, toMs, redis = null, opts) {
  return eventsBetween(await readCalendar(url, redis, opts), fromMs, toMs);
}

