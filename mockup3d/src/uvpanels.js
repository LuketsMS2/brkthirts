// Pattern mapping for garments whose UVs are already laid out as sewing pieces (one UV
// island per panel, like the quarter-zip model). Each island is classified from its 3D
// position, oriented so "up" on the garment is up on the pattern (and mirrored the way
// the piece is seen from outside), then fitted into its pattern canvas.
//
// Output per vertex: aPanel (which canvas) and aPC (coordinates on it, t = 1 at the top).

import { FIT, lookup } from './unwrap.js';

export const UV_PANEL = { front: 0, back: 1, sleeveLeft: 2, sleeveRight: 3, collar: 4, solid: 5, inner: 6, thread: 7, collarInner: 8 };

// The collar's UV island is bent differently from the production collar strips, so the
// collar is unrolled around the neck instead: u from the angle (back center = middle of
// the strip), height between the neck seam and the top edge at that angle, following the
// curved edges of the strip in the file. The outer strip goes outside, the inner one
// (lower in the file) on the side facing the neck.
function placeCollar(g, pos, nrm, panel, pc) {
  const s = FIT.collarStrip, BINS = 72;
  const cx = g.c[0], cz = g.c[2];
  const angle = (i) => Math.atan2(pos[i * 3] - cx, -(pos[i * 3 + 2] - cz));
  const bin = (a) => Math.min(BINS - 1, Math.floor(((a + Math.PI) / (2 * Math.PI)) * BINS));
  const lo = new Float32Array(BINS).fill(Infinity), hi = new Float32Array(BINS).fill(-Infinity);
  for (const i of g.verts) {
    const b = bin(angle(i)), y = pos[i * 3 + 1];
    lo[b] = Math.min(lo[b], y); hi[b] = Math.max(hi[b], y);
  }
  // Fill empty bins (e.g. the zipper opening) from neighbours.
  for (let b = 0; b < BINS; b++) if (!isFinite(lo[b])) {
    let d = 1;
    while (!isFinite(lo[(b + d) % BINS]) && !isFinite(lo[(b - d + BINS) % BINS])) d++;
    const src = isFinite(lo[(b + d) % BINS]) ? (b + d) % BINS : (b - d + BINS) % BINS;
    lo[b] = lo[src]; hi[b] = hi[src];
  }
  for (const i of g.verts) {
    const a = angle(i), b = bin(a);
    const u = 0.5 - a / (2 * Math.PI);
    const h = Math.min(1, Math.max(0, (pos[i * 3 + 1] - lo[b]) / Math.max(hi[b] - lo[b], 1e-4)));
    const inner = nrm[i * 3] * (pos[i * 3] - cx) + nrm[i * 3 + 2] * (pos[i * 3 + 2] - cz) < 0;
    const yFile = lookup(s.seam, u) - 6 + (lookup(s.top, u) + 8 - (lookup(s.seam, u) - 6)) * h + (inner ? s.innerOffset : 0);
    panel[i] = UV_PANEL.collar;
    pc[i * 2] = u;
    pc[i * 2 + 1] = 1 - yFile / s.h;
  }
}

function islands(index, uvCount) {
  const parent = Int32Array.from({ length: uvCount }, (_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let t = 0; t < index.length; t += 3) {
    parent[find(index[t + 1])] = find(index[t]);
    parent[find(index[t + 2])] = find(index[t]);
  }
  const groups = new Map();
  for (let t = 0; t < index.length; t += 3) {
    const r = find(index[t]);
    if (!groups.has(r)) groups.set(r, { tris: 0, verts: new Set() });
    const g = groups.get(r);
    g.tris++;
    for (let k = 0; k < 3; k++) g.verts.add(index[t + k]);
  }
  return [...groups.values()].map((g) => ({ tris: g.tris, verts: [...g.verts] }));
}

// Least-squares gradient of f over (u, v) for the given vertices.
function gradient(verts, uv, f) {
  let n = 0, su = 0, sv = 0, suu = 0, svv = 0, suv = 0, sf = 0, suf = 0, svf = 0;
  for (const i of verts) {
    const u = uv[i * 2], v = uv[i * 2 + 1], y = f(i);
    n++; su += u; sv += v; suu += u * u; svv += v * v; suv += u * v; sf += y; suf += u * y; svf += v * y;
  }
  const cu = suu - su * su / n, cv = svv - sv * sv / n, cuv = suv - su * sv / n;
  const cuf = suf - su * sf / n, cvf = svf - sv * sf / n, det = cu * cv - cuv * cuv || 1e-12;
  return [(cuf * cv - cvf * cuv) / det, (cvf * cu - cuf * cuv) / det];
}

const stats = (verts, pos) => {
  const c = [0, 0, 0], min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const i of verts) for (let k = 0; k < 3; k++) {
    const p = pos[i * 3 + k];
    c[k] += p; min[k] = Math.min(min[k], p); max[k] = Math.max(max[k], p);
  }
  return { c: c.map((v) => v / verts.length), min, max };
};

// The fabric weave is tiled over the mesh UVs, but the atlas packs islands at different
// scales (the collar is much smaller than its real size), so the weave would look bigger
// there. Each island's UVs are rescaled around its centre to the front's texels per metre.
// The print itself uses aPC, so only the tiled relief is affected.
function equalizeTexelDensity(geometry, list, ref) {
  const pos = geometry.getAttribute('position').array;
  const uvAttr = geometry.getAttribute('uv');
  const uv = uvAttr.array, index = geometry.index.array;
  const owner = new Int32Array(uvAttr.count).fill(-1);
  list.forEach((g, k) => g.verts.forEach((v) => (owner[v] = k)));
  const a3 = new Float64Array(list.length), a2 = new Float64Array(list.length);
  for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [index[t], index[t + 1], index[t + 2]], k = owner[a];
    const e1 = [0, 1, 2].map((i) => pos[b * 3 + i] - pos[a * 3 + i]), e2 = [0, 1, 2].map((i) => pos[c * 3 + i] - pos[a * 3 + i]);
    a3[k] += Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
    a2[k] += Math.abs((uv[b * 2] - uv[a * 2]) * (uv[c * 2 + 1] - uv[a * 2 + 1]) - (uv[c * 2] - uv[a * 2]) * (uv[b * 2 + 1] - uv[a * 2 + 1])) / 2;
  }
  const r = list.indexOf(ref), refDensity = Math.sqrt(a2[r] / a3[r]);
  list.forEach((g, k) => {
    if (!a2[k] || !a3[k]) return;
    const s = refDensity / Math.sqrt(a2[k] / a3[k]);
    let cu = 0, cv = 0;
    for (const v of g.verts) { cu += uv[v * 2]; cv += uv[v * 2 + 1]; }
    cu /= g.verts.length; cv /= g.verts.length;
    for (const v of g.verts) {
      uv[v * 2] = cu + (uv[v * 2] - cu) * s;
      uv[v * 2 + 1] = cv + (uv[v * 2 + 1] - cv) * s;
    }
  });
  uvAttr.needsUpdate = true;
  return refDensity;
}

// The collar island is unevenly stretched (the front ends far more than the back), so a
// single scale isn't enough: its relief UVs are rebuilt from the real length around the
// neck and the height, at the reference density.
function collarReliefUv(g, pos, uv, density) {
  const cx = g.c[0], cz = g.c[2];
  let r = 0;
  for (const i of g.verts) r += Math.hypot(pos[i * 3] - cx, pos[i * 3 + 2] - cz);
  r /= g.verts.length;
  for (const i of g.verts) {
    const a = Math.atan2(pos[i * 3] - cx, -(pos[i * 3 + 2] - cz));
    uv[i * 2] = a * r * density;
    uv[i * 2 + 1] = pos[i * 3 + 1] * density;
  }
}

// Returns null when the UVs don't look like separate garment pieces.
export function computeUvPanels(geometry, aspects) {
  const pos = geometry.getAttribute('position').array;
  const uvAttr = geometry.getAttribute('uv');
  if (!uvAttr || !geometry.index) return null;
  const uv = uvAttr.array;
  const list = islands(geometry.index.array, uvAttr.count).map((g) => ({ ...g, ...stats(g.verts, pos) }));
  list.sort((a, b) => b.tris - a.tris);
  const total = list.reduce((s, g) => s + g.tris, 0);
  const H = Math.max(...list.map((g) => g.max[1])) - Math.min(...list.map((g) => g.min[1]));
  // Four big pieces (2 sleeves + front + back) must hold most of the garment.
  if (list.length < 4 || list.slice(0, 4).reduce((s, g) => s + g.tris, 0) < total * 0.6) return null;

  const big = list.slice(0, 4);
  const sleeves = [...big].sort((a, b) => Math.abs(b.c[0]) - Math.abs(a.c[0])).slice(0, 2);
  const torso = big.filter((g) => !sleeves.includes(g));
  if (Math.sign(sleeves[0].c[0]) === Math.sign(sleeves[1].c[0])) return null;
  const [front, back] = torso[0].c[2] > torso[1].c[2] ? torso : [torso[1], torso[0]];
  const top = Math.max(front.max[1], back.max[1]);
  const rest = list.slice(4);
  // Collar: the largest remaining piece reaching above the torso panels.
  const collar = rest.find((g) => g.max[1] > top - 0.02 && g.tris > total * 0.02) ?? null;
  // Hem bands: wide pieces below the torso panels.
  const hems = rest.filter((g) => g !== collar && g.max[1] < Math.min(front.min[1], back.min[1]) + 0.05 * H && g.max[0] - g.min[0] > 0.2 * H);

  const n = uvAttr.count;
  const panel = new Float32Array(n).fill(UV_PANEL.solid), pc = new Float32Array(n * 2).fill(0.5);
  const hemFrac = hems.length ? Math.max(...hems.map((g) => g.max[1] - g.min[1])) / (top - Math.min(...hems.map((g) => g.min[1]))) : 0;

  // Orients an island and writes its pattern coordinates into the [s0,s1] x [t0,t1] window
  // of a canvas with the given aspect (width / height), keeping the island's proportions.
  const place = (g, id, horiz, aspect, win = { s0: 0, s1: 1, t0: 0, t1: 1 }, upFrom = g.verts) => {
    let [gu, gv] = gradient(upFrom, uv, (i) => pos[i * 3 + 1]);
    const len = Math.hypot(gu, gv) || 1;
    gu /= len; gv /= len;
    let [pu, pv] = [gv, -gu];
    const [hu, hv] = gradient(upFrom, uv, horiz);
    if (hu * pu + hv * pv < 0) { pu = -pu; pv = -pv; }
    let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
    const st = g.verts.map((i) => {
      const s = uv[i * 2] * pu + uv[i * 2 + 1] * pv, t = uv[i * 2] * gu + uv[i * 2 + 1] * gv;
      s0 = Math.min(s0, s); s1 = Math.max(s1, s); t0 = Math.min(t0, t); t1 = Math.max(t1, t);
      return [s, t];
    });
    // Fit (contain) into the window, preserving the island's aspect.
    const ww = (win.s1 - win.s0) * aspect, wh = win.t1 - win.t0;
    const k = Math.min(ww / (s1 - s0), wh / (t1 - t0));
    const sm = (s0 + s1) / 2, tm = (t0 + t1) / 2;
    g.verts.forEach((i, j) => {
      panel[i] = id;
      pc[i * 2] = (win.s0 + win.s1) / 2 + ((st[j][0] - sm) * k) / aspect;
      pc[i * 2 + 1] = (win.t0 + win.t1) / 2 + (st[j][1] - tm) * k;
    });
  };

  // Seen from outside: the front's left is the garment's -x, the back's left is +x. On the
  // sleeves the front of the arm is on the viewer's left for the +x (wearer's left) sleeve.
  const X = (i) => pos[i * 3], Z = (i) => pos[i * 3 + 2];
  const torsoWin = { s0: 0, s1: 1, t0: hemFrac, t1: 1 };
  place(front, UV_PANEL.front, X, aspects.front, torsoWin);
  place(back, UV_PANEL.back, (i) => -X(i), aspects.back, torsoWin);
  for (const s of sleeves) {
    const left = s.c[0] > 0;
    place(s, left ? UV_PANEL.sleeveLeft : UV_PANEL.sleeveRight, left ? (i) => -Z(i) : Z, left ? aspects.sleeveLeft : aspects.sleeveRight);
  }
  for (const h of hems) {
    const isFront = h.c[2] > 0;
    place(h, isFront ? UV_PANEL.front : UV_PANEL.back, isFront ? X : (i) => -X(i), isFront ? aspects.front : aspects.back, { s0: 0, s1: 1, t0: 0, t1: hemFrac });
  }
  if (collar) placeCollar(collar, pos, geometry.getAttribute('normal').array, panel, pc);
  const density = equalizeTexelDensity(geometry, list, front);
  if (collar) collarReliefUv(collar, pos, uv, density);

  // Everything else (cuffs, zipper parts) stays UV_PANEL.solid. The outer rib cuff is part
  // of each sleeve island; its top is the top of the inner cuff pieces beside the sleeves.
  const cuffParts = rest.filter((g) => g !== collar && !hems.includes(g) && Math.abs(g.c[0]) > 0.2 && g.max[1] < 0.3 * H + Math.min(...list.map((q) => q.min[1])));
  const cuffTop = cuffParts.length ? Math.max(...cuffParts.map((g) => g.max[1])) : -Infinity;
  return {
    cuffTop, panel, pc, pieces: { front, back, sleeves, collar, hems, solid: rest.filter((g) => g !== collar && !hems.includes(g)) } };
}
