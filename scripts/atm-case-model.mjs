// Binary STL (tray, lid) -> one compact file: per part, int16 positions (1/500 mm), int8 creased normals, uint32 indices
import fs from 'fs';
const [tray, lid, out] = process.argv.slice(2);
const C = [44, 30.2, 11.5], Q = 500, COS = Math.cos(35 * Math.PI / 180);
function read(f, tf) {
  const b = fs.readFileSync(f), n = b.readUInt32LE(80), p = new Float64Array(n * 9);
  for (let i = 0; i < n; i++) for (let v = 0; v < 3; v++) {
    const o = 84 + i * 50 + 12 + v * 12; const t = tf([b.readFloatLE(o), b.readFloatLE(o + 4), b.readFloatLE(o + 8)]);
    for (let k = 0; k < 3; k++) p[i * 9 + v * 3 + k] = t[k] - C[k];
  }
  // a transform with a mirror flips winding
  return { p, n };
}
function pack(part, flip) {
  const { p, n } = part, fn = new Float64Array(n * 3), key = new Array(n * 3), at = new Map();
  for (let i = 0; i < n; i++) {
    if (flip) for (let k = 0; k < 3; k++) { const t = p[i*9+3+k]; p[i*9+3+k] = p[i*9+6+k]; p[i*9+6+k] = t; }
    const a = [p[i*9+3]-p[i*9], p[i*9+4]-p[i*9+1], p[i*9+5]-p[i*9+2]], c = [p[i*9+6]-p[i*9], p[i*9+7]-p[i*9+1], p[i*9+8]-p[i*9+2]];
    const x = a[1]*c[2]-a[2]*c[1], y = a[2]*c[0]-a[0]*c[2], z = a[0]*c[1]-a[1]*c[0];
    fn[i*3] = x; fn[i*3+1] = y; fn[i*3+2] = z;   // area-weighted
    for (let v = 0; v < 3; v++) { const k = Math.round(p[i*9+v*3]*Q)+','+Math.round(p[i*9+v*3+1]*Q)+','+Math.round(p[i*9+v*3+2]*Q); key[i*3+v] = k; (at.get(k) || at.set(k, []).get(k)).push(i); }
  }
  const unit = i => { const l = Math.hypot(fn[i*3], fn[i*3+1], fn[i*3+2]) || 1; return [fn[i*3]/l, fn[i*3+1]/l, fn[i*3+2]/l]; };
  const pos = [], nor = [], idx = [], seen = new Map();
  for (let i = 0; i < n; i++) {
    const u = unit(i);
    for (let v = 0; v < 3; v++) {
      const k = key[i*3+v]; let s = [0, 0, 0];
      for (const j of at.get(k)) { const w = unit(j); if (w[0]*u[0]+w[1]*u[1]+w[2]*u[2] >= COS) { s[0] += fn[j*3]; s[1] += fn[j*3+1]; s[2] += fn[j*3+2]; } }
      const l = Math.hypot(...s) || 1, q = s.map(x => Math.round(x / l * 127));
      const kk = k + '|' + q.join(',');
      let ix = seen.get(kk);
      if (ix === undefined) { ix = pos.length / 3; seen.set(kk, ix); k.split(',').forEach(x => pos.push(+x)); nor.push(...q); }
      idx.push(ix);
    }
  }
  return { pos, nor, idx };
}
const T = read(tray, v => v);
const L = read(lid, v => [v[0], 60.4 - v[1], 23 - v[2]]);   // un-flip the lid (exported top-down for printing)
// The site shows the case turned over (the bottom's a\u2122 up), which left the raised local / assets on the front
// upside down: that face (a plain rectangle, so it lands on itself) is turned half a turn to read the right way
for (let i = 0; i < L.n; i++) {
  let front = true;
  for (let v = 0; v < 3; v++) if (L.p[i*9+v*3+1] + C[1] > 0.001) front = false;
  if (front) for (let v = 0; v < 3; v++) { const o = i*9+v*3; L.p[o] = (88 - (L.p[o] + C[0])) - C[0]; L.p[o+2] = (32.1 - (L.p[o+2] + C[2])) - C[2]; }
}
// The tray's pressed-in a™ and local-assets.com (0.5 mm deep in the bottom) as a part of their own, so it can take
// the print's rougher, darker texture: every triangle lying within that 0.5 mm, except the bottom face itself
function split(part) {
  const keep = [], mark = [];
  for (let i = 0; i < part.n; i++) {
    let mx = -1e9, flat = true;
    for (let v = 0; v < 3; v++) { const z = part.p[i*9+v*3+2] + C[2]; mx = Math.max(mx, z); if (Math.abs(z) > 1e-3) flat = false; }
    (mx <= 0.501 && !flat ? mark : keep).push(i);
  }
  const pick = ids => { const p = new Float64Array(ids.length * 9); ids.forEach((t, j) => p.set(part.p.subarray(t * 9, t * 9 + 9), j * 9)); return { p, n: ids.length }; };
  return [pick(keep), pick(mark)];
}
const [TK, TM] = split(T);
const parts = [pack(TK, false), pack(TM, false), pack(L, false)];
const bufs = [Buffer.from('ATM1')];
const hdr = Buffer.alloc(4); hdr.writeUInt32LE(parts.length); bufs.push(hdr);
for (const pt of parts) {
  const h = Buffer.alloc(8); h.writeUInt32LE(pt.pos.length / 3); h.writeUInt32LE(pt.idx.length, 4); bufs.push(h);
  bufs.push(Buffer.from(new Int16Array(pt.pos).buffer));
  const nb = Buffer.from(new Int8Array(pt.nor).buffer); bufs.push(nb, Buffer.alloc((4 - (pt.pos.length * 2 + nb.length) % 4) % 4));
  bufs.push(Buffer.from(new Uint32Array(pt.idx).buffer));
  console.log('verts', pt.pos.length / 3, 'tris', pt.idx.length / 3);
}
fs.writeFileSync(out, Buffer.concat(bufs));
