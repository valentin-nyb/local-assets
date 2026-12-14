import { blist as list, bcopy as copy, bdel as del } from './_brandstore.js';
import { cachedThumbs } from './_asset-cache.js';

// Uploaded marketing thumbnails live in Vercel Blob as plain PNG/JPEG files:
//   thumbnails/<venue>/<base64url(passthrough)>__<timestamp>-<random>.<png|jpg>

export function thumbnailPrefix(venueSlug) {
  const safe = String(venueSlug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  return `thumbnails/${safe}/`;
}

export function encodeThumbPassthrough(passthrough) {
  return Buffer.from(passthrough, 'utf8').toString('base64url');
}

function decodeThumbPassthrough(pathname, prefix) {
  const encoded = pathname.slice(prefix.length).split('__')[0];
  try { return Buffer.from(encoded, 'base64url').toString('utf8'); } catch { return null; }
}

// Returns the venue's thumbnails shaped like Mux assets, so the dashboard's
// passthrough/date matching works on them unchanged.
// A session's thumbnails go with it when it's put under another artist (Who played, api/session-meta.js
// moveArtist). They're files named by the artist, not videos, so moving the recordings left them under the old
// name: the session then deleted without them, and they stayed in storage. Returns how many moved.
export async function moveThumbnails(venueSlug, artist, date, to) {
  const prefix = thumbnailPrefix(venueSlug), from = String(artist).toUpperCase().trim() + ' // THUMB';
  const moved = [];
  let cursor;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const b of page.blobs) {
      const tag = decodeThumbPassthrough(b.pathname, prefix) || '';
      if (!tag.toUpperCase().startsWith(from)) continue;
      const d = (tag.match(/D:(\d{4}-\d{2}-\d{2})/) || [])[1] || new Date(b.uploadedAt).toISOString().slice(0, 10);
      if (d !== date) continue;
      const rest = b.pathname.slice(prefix.length).split('__').slice(1).join('__');
      const path = prefix + encodeThumbPassthrough(to + tag.slice(artist.length)) + '__' + rest;
      await copy(b.url, path, { access: 'public', addRandomSuffix: false, allowOverwrite: true });
      moved.push(b.url);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  if (moved.length) await del(moved);   // only after every copy is made
  return moved.length;
}

export function listThumbnailAssets(venueSlug) {
  return cachedThumbs(venueSlug, () => listThumbnailAssetsNow(venueSlug));
}
async function listThumbnailAssetsNow(venueSlug) {
  const prefix = thumbnailPrefix(venueSlug);
  const assets = [];
  let cursor;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const b of page.blobs) {
      const passthrough = decodeThumbPassthrough(b.pathname, prefix);
      if (!passthrough || !passthrough.includes('// THUMB')) continue;
      assets.push({
        id:           'blob:' + b.pathname,
        source:       'blob',
        status:       'ready',
        passthrough,
        name:         passthrough,
        created_at:   String(Math.floor(new Date(b.uploadedAt).getTime() / 1000)),
        playback_ids: [],
        meta:         { thumbnail_url: b.url },
        size:         b.size,
      });
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return assets;
}
