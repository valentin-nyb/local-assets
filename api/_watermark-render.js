import sharp from 'sharp';
import opentype from 'opentype.js';
import { readUrl } from './_brandstore.js';

// Renders the Brand Kit watermark as a full-frame transparent PNG (1080×1920 for vertical clips),
// laid out exactly like the clip worker (server/jobs/watermark.js) and the Brand Kit preview.
// Mux puts it over a clip as an overlay covering the whole frame.

const BOX = { s: [180, 120], m: [260, 180], l: [380, 270] };
const TEXT_PX = { s: 48, m: 66, l: 102, xl: 118 };
// Large in the horizontal frame is a little smaller (same height, wider frame)
const textPx = (size, L) => (L && L.W > L.H && size === 'l' ? 92 : L && L.W > L.H && size === 'xl' ? 106 : TEXT_PX[size] || TEXT_PX.m);
const TEXT_MAX_WIDTH = 760;
const STACK_GAP = 24;
// Vertical: inside the Reels / TikTok / Shorts safe zone. The app's top bar (~13%), the username, caption and
// sound line (bottom ~21%) and the like / comment / share column on the right (~14%) cover the edges of the frame
export const VERTICAL = { W: 1080, H: 1920, mx: 60, mxR: 150, top: 250, bottom: 400 };
export const HORIZONTAL = { W: 1920, H: 1080, mx: 60, mxR: 60, top: 52, bottom: 52 };

async function download(url) {
  const r = await fetch(await readUrl(url), { signal: AbortSignal.timeout(20000) });   // Brand Kit files: a signed link
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

// The frame of an animated image with the most visible pixels, as a PNG; a still image is returned as it is
async function fullestFrame(src) {
  const meta = await sharp(src, { animated: true }).metadata();
  const pages = meta.pages || 1;
  if (pages < 2) return src;
  const ph = meta.pageHeight || meta.height, w = meta.width;
  const { data, info } = await sharp(src, { animated: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels, per = w * ph * ch;
  let best = 0, bestCount = -1;
  for (let p = 0; p < pages; p++) {
    let n = 0;
    for (let i = p * per + 3; i < (p + 1) * per; i += ch * 4) if (data[i] > 128) n++;
    if (n > bestCount) { bestCount = n; best = p; }
  }
  return sharp(src, { page: best }).png().toBuffer();
}

async function logoLayer(wm, s = 1) {
  const box = BOX[wm.size] || BOX.m;
  // SVG and PDF logos are drawn from their vectors at a high density, so they stay sharp at any size
  let src = await download(wm.url);
  // A moving logo (GIF / animated WebP) on a still picture: its fullest frame, where the whole logo shows
  src = await fullestFrame(src).catch(() => src);
  const vector = /\.(svg|pdf)(\?|$)/i.test(wm.url) || /^\s*(<\?xml|<svg)/.test(src.subarray(0, 200).toString());
  // The empty margin around the logo is cut off first, so the logo itself fills the size's box
  let trimmed = await sharp(src, { density: vector ? Math.min(2400, Math.round(300 * s * 2)) : 72 }).trim({ threshold: 10 }).png().toBuffer().catch(() => null);
  if (!trimmed) trimmed = await sharp(src, { density: vector ? Math.min(2400, Math.round(300 * s * 2)) : 72 }).png().toBuffer();
  const { data, info } = await sharp(trimmed)
    .resize({ width: Math.round(box[0] * s), height: Math.round(box[1] * s), fit: 'inside', withoutEnlargement: false, kernel: 'lanczos3' })
    .png().toBuffer({ resolveWithObject: true });
  return { input: data, w: info.width, h: info.height };
}

// The title, and the subtitle under it in its own font (smaller), as one block lined up on the side
// of its corner. Each line shrinks on its own when wider than maxWidth.
export const SUB_SCALE = 0.6, SUB_GAP = 0.2, LIST_GAP = 0.12;
// A B2B / B3B… title as a list, one artist a line: "A B3B B B3B C" → ["A B3B", "B B3B", "C"]; null when it isn't one
export function b2bLines(v) {
  const m = /\s+(B\d+B)\s+/i.exec(String(v || ''));
  if (!m) return null;
  const n = String(v).split(/\s+B\d+B\s+/i);
  return n.map((x, i) => (i < n.length - 1 ? x + ' ' + m[1] : x));
}
async function textLayer(text, size, maxWidth, s = 1, align = 'l', L = null) {
  const lines = [{ font: opentype.parse(new Uint8Array(await download(text.font)).buffer), value: text.value, k: 1 }];
  if (text.sub?.value && text.sub.font) {
    try { lines.push({ font: opentype.parse(new Uint8Array(await download(text.sub.font)).buffer), value: text.sub.value, k: SUB_SCALE }); }
    catch (e) { console.error('[watermark-render] subtitle:', e.message); }
  }
  // A long title (a B2B) shrinks on its own: the subtitle keeps its size (never over 80% of the title's), so it stays readable
  const base = textPx(size, L) * s;
  lines.forEach(l => { l.px = base * l.k; });
  const bbOf = l => l.font.getPath(l.value, 0, 0, l.px).getBoundingBox();
  const wOf = l => { const b = bbOf(l); return b.x2 - b.x1; };
  const fit = l => { const w = wOf(l); if (w > maxWidth) l.px = l.px * maxWidth / w; };
  // A B2B / B3B… too wide for one line becomes a list, one artist a line, so it keeps its size
  const list = wOf(lines[0]) > maxWidth ? b2bLines(text.value) : null;
  if (list) lines.splice(0, 1, ...list.map(v => ({ ...lines[0], value: v })));
  const nT = list ? list.length : 1, title = lines.slice(0, nT);
  const widest = Math.max(...title.map(wOf));
  if (widest > maxWidth) title.forEach(l => { l.px = l.px * maxWidth / widest; });
  if (lines[nT]) { lines[nT].px = Math.min(lines[nT].px, title[0].px * 0.8); fit(lines[nT]); }
  const px = title[0].px;
  const bbs = lines.map(bbOf), width = Math.max(...bbs.map(b => b.x2 - b.x1));
  if (!(bbs[0].x2 > bbs[0].x1)) throw new Error('Text has no visible characters in this font');
  const pad = Math.round(12 * s), gap = px * SUB_GAP;
  // The title's lines share one step, so a list reads evenly (one line: the same as its own box)
  const asc = Math.max(...bbs.slice(0, nT).map(b => -b.y1)), desc = Math.max(...bbs.slice(0, nT).map(b => b.y2));
  let y = pad, paths = '';
  lines.forEach((l, i) => {
    const b = bbs[i], lw = b.x2 - b.x1;
    if (!(lw > 0)) return;
    const x = (align === 'r' ? pad + width - lw : align === 'c' ? pad + (width - lw) / 2 : pad) - b.x1;
    if (i < nT) {
      paths += `<path d="${l.font.getPath(l.value, x, y + asc, l.px).toPathData(2)}"/>`;
      y += asc + desc + (i < nT - 1 ? px * LIST_GAP : gap);
      return;
    }
    paths += `<path d="${l.font.getPath(l.value, x, y - b.y1, l.px).toPathData(2)}"/>`;
    y += (b.y2 - b.y1) + gap;
  });
  const w = Math.ceil(width) + pad * 2, h = Math.ceil(y - gap) + pad;
  const black = text.color === 'black';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g fill="${black ? '#000' : '#fff'}">${paths}</g></svg>`;
  return { input: await sharp(Buffer.from(svg)).png().toBuffer(), w, h };
}

// Applies opacity to a PNG layer
async function withOpacity(layer, opacity) {
  const a = Math.min(1, Math.max(0.3, Number(opacity) || 0.9));
  if (a >= 1) return layer;
  const input = await sharp(layer.input).ensureAlpha()
    .composite([{ input: Buffer.from([255, 255, 255, Math.round(a * 255)]), raw: { width: 1, height: 1, channels: 4 }, tile: true, blend: 'dest-in' }])
    .png().toBuffer();
  return { ...layer, input };
}

// width: the clip's real width in px. The layout is designed at L.W and scaled up, so on a 4K clip
// the watermark is drawn at 4K instead of being stretched.
// An animated logo (a GIF or animated WebP with more than one frame): its frame size, else null
export async function animatedLogo(wm) {
  if (!wm?.url || !/\.(gif|webp)(\?|$)/i.test(wm.url)) return null;
  try {
    const m = await sharp(await download(wm.url), { animated: true }).metadata();
    return (m.pages || 1) > 1 ? { w: m.width, h: m.pageHeight || m.height } : null;
  } catch { return null; }
}

// For an animated logo: the still parts (text) as a full-frame PNG, and where the moving logo goes,
// laid out exactly as renderWatermarkPng would place a still logo of the same size
export async function renderWatermarkParts(wm, L = VERTICAL, width = L.W, frame) {
  const s = Math.max(1, width / L.W);
  const box = BOX[wm.size] || BOX.m;
  const k = Math.min(box[0] * s / frame.w, box[1] * s / frame.h);
  const w = Math.max(2, Math.round(frame.w * k / 2) * 2), h = Math.max(2, Math.round(frame.h * k / 2) * 2);
  return compose(wm, L, width, { w, h });
}

export async function renderWatermarkPng(wm, L = VERTICAL, width = L.W) {
  return (await compose(wm, L, width, null)).png;
}

const HOUSE_MARK = 'https://local-assets.com/logos/White@2x.png';
let houseSrc = null;
async function houseLayer(s = 1) {
  if (!houseSrc) houseSrc = await download(HOUSE_MARK);
  const { data, info } = await sharp(houseSrc).trim({ threshold: 10 }).resize({ width: Math.round(220 * s), kernel: 'lanczos3' }).png().toBuffer({ resolveWithObject: true });
  return { input: data, w: info.width, h: info.height };
}

async function compose(wm, L, width, movingLogo) {
  const s = Math.max(1, width / L.W);
  if (s !== 1) L = { W: Math.round(L.W * s), H: Math.round(L.H * s), mx: L.mx * s, mxR: (L.mxR ?? L.mx) * s, top: L.top * s, bottom: L.bottom * s };
  const position = wm.position || 'bl';
  const layers = [];
  let logo = null;
  if (movingLogo) logo = { input: null, w: movingLogo.w, h: movingLogo.h, moving: true };
  else if (wm.url) logo = await logoLayer(wm, s).catch(e => { console.error('[watermark-render] logo:', e.message); return null; });
  // cc: centred in the frame (text set in the middle too goes under the logo)
  const place = (pos, w, h, shift) => pos === 'cc'
    ? { left: Math.round((L.W - w) / 2), top: Math.round((L.H - h) / 2 + shift) }
    : {
      left: Math.round(pos[1] === 'l' ? L.mx : L.W - (L.mxR ?? L.mx) - w),
      top: Math.round(pos[0] === 't' ? L.top + shift : L.H - L.bottom - shift - h),
    };
  if (logo) layers.push({ ...logo, ...place(position, logo.w, logo.h, 0) });
  if (wm.text?.value && wm.text.font) {
    const tPos = wm.text.position || 'br';
    const sameRow = logo && tPos !== position && tPos[0] === position[0];
    // Both in the middle: side by side, the text then the logo, centred together
    const besides = logo && tPos === 'cc' && position === 'cc', G = 32 * s;
    const room = besides ? Math.min(TEXT_MAX_WIDTH * s, L.W - L.mx - (L.mxR ?? L.mx) - logo.w - G) : sameRow ? Math.min(TEXT_MAX_WIDTH * s, L.W - L.mx - (L.mxR ?? L.mx) - logo.w - 48 * s) : TEXT_MAX_WIDTH * s;
    const t = await textLayer(wm.text, wm.text.size || wm.size, room, s, besides ? 'l' : tPos[1], L).catch(e => { console.error('[watermark-render] text:', e.message); return null; });
    if (t && besides) {
      const lg = layers[0], left = Math.round((L.W - (t.w + G + logo.w)) / 2);
      layers.push({ ...t, left, top: Math.round((L.H - t.h) / 2) });
      lg.left = Math.round(left + t.w + G); lg.top = Math.round((L.H - logo.h) / 2);
    } else if (t) {
      // Same corner: next to the logo. Same row, other side: on the same edge margin as the logo,
      // so a text size never moves where the text starts.
      const shift = !logo ? 0 : tPos === position ? logo.h + STACK_GAP * s : 0;
      layers.push({ ...t, ...place(tPos, t.w, t.h, shift) });
    }
  }
  // Free plan: a small local / assets™ wordmark in a corner the Brand Kit isn't using (api/_watermark.js)
  if (wm.house) {
    const used = [logo ? position : null, wm.text?.value ? (wm.text.position || 'br') : null];
    const corner = ['tr', 'tl', 'br', 'bl'].find(c => !used.includes(c)) || 'tr';
    const h = await houseLayer(s).catch(e => { console.error('[watermark-render] house mark:', e.message); return null; });
    if (h) layers.push({ ...h, ...place(corner, h.w, h.h, 0), house: true });
  }
  const moving = layers.find(l => l.moving) || null;
  const still = layers.filter(l => !l.moving);
  const logoAt = moving ? { left: moving.left, top: moving.top, w: moving.w, h: moving.h, opacity: Math.min(1, Math.max(0.3, Number(wm.opacity) || 0.9)), W: L.W, H: L.H } : null;
  if (!still.length) return { png: moving ? await sharp({ create: { width: L.W, height: L.H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer() : null, logoAt };
  const faded = await Promise.all(still.map(l => withOpacity(l, l.house ? 0.85 : wm.opacity)));
  const png = await sharp({ create: { width: L.W, height: L.H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(faded.map(l => ({ input: l.input, left: l.left, top: l.top })))
    .png().toBuffer();
  return { png, logoAt };
}
