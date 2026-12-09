// Pattern unwrap for single-mesh shirts without per-panel UVs.
//
// Every vertex gets `aPrint = (u, t, panel)`: which pattern piece covers it and where on
// that piece's artwork it lands (t is bottom-up, like texture coordinates). Torso and
// sleeves are unrolled by real arc length along their cross-sections, so artwork keeps
// its proportions around the body instead of stretching at the sides.
//
// FIT holds the default model's calibration, measured against the reference renders in
// PROJECAO/3D (grid lines of the 150 dpi pattern files): heights in model units (y up,
// hem at 0), widths as arc length covered by the full pattern width.

export const PANEL = { front: 0, back: 1, sleeveLeft: 2, sleeveRight: 3, collar: 4, cuff: 5 };

export const FIT = {
  front: { top: 0.9695, height: 0.997, width: 0.604 },
  back: { top: 1.046, height: 1.028, width: 0.633 },
  sleeve: { top: 0.892, height: 0.751, width: 0.603 },
  cuffTop: 0.154,
  // Rib cuff seam: a plane perpendicular to the forearm, which leans forward towards the
  // wrist (the sleeve center moves ~0.04 forward between y 0.25 and 0.10), through a point
  // at the seam height on the sleeve axis. The black rib is below it.
  cuffSeam: { y: 0.146, z: 0.06, normal: [0, 0.97, -0.24] },
  // Armhole seam on the silhouette: straight gap below the armpit, curving out to the shoulder point.
  armpit: { y: 0.58, x: 0.255 },
  shoulder: { y: 0.908, x: 0.324 },
  // Fraction of the half circumference covered by the front before the side seam.
  sideSeam: 0.5,
  // Standing collar: neck seam and top edge heights at the back and front, footprint ellipse.
  collar: { seamBack: 0.978, seamFront: 0.935, topBack: 1.047, topFront: 0.99, rx: 0.14, rz: 0.12, cz: -0.01 },
  // Collar pattern: two strips (outer on top, inner below) in a 3071x834 file. Outer strip
  // edges in file pixels, sampled at 33 evenly spaced columns (the ends taper to a point).
  collarStrip: {
    h: 834,
    innerOffset: 392,
    top: [140, 79, 42, 10, 15, 33, 52, 68, 81, 91, 99, 105, 109, 113, 115, 116, 117, 117, 115, 113, 109, 105, 99, 91, 81, 68, 52, 33, 15, 10, 42, 79, 140],
    seam: [140, 206, 262, 303, 335, 361, 382, 400, 414, 424, 432, 436, 436, 436, 436, 436, 436, 436, 436, 436, 436, 436, 432, 424, 414, 400, 382, 361, 335, 303, 262, 207, 140],
  },
};

export const lookup = (table, u) => {
  const k = Math.min(table.length - 1.001, Math.max(0, u * (table.length - 1)));
  const i = Math.floor(k);
  return table[i] + (table[i + 1] - table[i]) * (k - i);
};

const TWO_PI = Math.PI * 2;
const BAND = 0.01;

const blend = (a, b, k) => a + (b - a) * k;
// 0 at the back center, 1 at the front center.
const frontness = (x, z, cz) => (1 - Math.cos(Math.atan2(x, -(z - cz)))) / 2;

function sleeveThreshold(y, fit) {
  if (y <= fit.armpit.y) return fit.armpit.x;
  const t = Math.min(1, (y - fit.armpit.y) / (fit.shoulder.y - fit.armpit.y));
  return fit.armpit.x + (fit.shoulder.x - fit.armpit.x) * t ** 1.5;
}

function isCollar(x, y, z, fit) {
  const c = fit.collar;
  const f = frontness(x, z, c.cz);
  if (y < blend(c.seamBack, c.seamFront, f)) return false;
  return (x / c.rx) ** 2 + ((z - c.cz) / c.rz) ** 2 <= 1.15;
}

// Gaussian blur of a 1D array; `wrap` treats it as circular.
function blur1d(a, sigma, wrap) {
  const R = Math.ceil(sigma * 2.5), n = a.length, out = new Float32Array(n);
  const w = Array.from({ length: 2 * R + 1 }, (_, j) => Math.exp(-((j - R) ** 2) / (2 * sigma * sigma)));
  for (let k = 0; k < n; k++) {
    let s = 0, ws = 0;
    for (let j = -R; j <= R; j++) {
      let q = k + j;
      if (wrap) q = (q + n) % n;
      else if (q < 0 || q >= n) continue;
      s += a[q] * w[j + R];
      ws += w[j + R];
    }
    out[k] = s / ws;
  }
  return out;
}

// Builds a closed outline per height band (max radius per angle bin around the band's
// center) and returns cumulative arc length at each bin, starting at angle -PI. Radii
// and centers are blurred across angle and height so cloth wrinkles don't make the
// unrolled grid jagged.
function bandOutlines(pos, members, bins, centerOf, angleOf) {
  const groups = new Map();
  for (const i of members) {
    const b = Math.floor(pos[i * 3 + 1] / BAND);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(i);
  }
  const keys = [...groups.keys()].sort((a, b) => a - b);
  if (!keys.length) return new Map();
  const b0 = keys[0], nb = keys.at(-1) - b0 + 1;

  // Per-band centers and raw radii (null where a band has no points).
  const centers = new Array(nb).fill(null), radii = new Array(nb).fill(null);
  for (const [b, idx] of groups) {
    const c = centerOf(idx);
    const r = new Float32Array(bins).fill(-1);
    for (const i of idx) {
      const a = angleOf(pos[i * 3], pos[i * 3 + 2], c);
      const k = Math.min(bins - 1, Math.floor(((a + Math.PI) / TWO_PI) * bins));
      r[k] = Math.max(r[k], Math.hypot(pos[i * 3] - c.x, pos[i * 3 + 2] - c.z));
    }
    if (!r.some((v) => v >= 0)) continue;
    for (let k = 0; k < bins; k++) {
      if (r[k] >= 0) continue;
      let p = k, n = k;
      while (r[(p + bins) % bins] < 0) p--;
      while (r[n % bins] < 0) n++;
      r[k] = blend(r[(p + bins) % bins], r[n % bins], (k - p) / (n - p));
    }
    centers[b - b0] = c;
    radii[b - b0] = blur1d(r, bins / 64, true);
  }
  // Fill missing bands from the nearest band, then blur across height.
  for (let j = 0; j < nb; j++) {
    if (radii[j]) continue;
    let d = 1;
    while (!radii[j - d] && !radii[j + d]) d++;
    const src = radii[j - d] ? j - d : j + d;
    radii[j] = Float32Array.from(radii[src]);
    centers[j] = centers[src];
  }
  const cx = blur1d(Float32Array.from(centers, (c) => c.x), 3, false);
  const cz = blur1d(Float32Array.from(centers, (c) => c.z), 3, false);
  const raw = radii.map((r) => Float32Array.from(r));
  for (let k = 0; k < bins; k++) {
    const col = blur1d(Float32Array.from(raw, (r) => r[k]), 3, false);
    for (let j = 0; j < nb; j++) radii[j][k] = col[j];
  }

  const out = new Map();
  for (let j = 0; j < nb; j++) {
    const r = radii[j];
    const len = new Float32Array(bins + 1);
    for (let k = 1; k <= bins; k++) {
      const a0 = -Math.PI + ((k - 0.5) / bins) * TWO_PI, a1 = -Math.PI + ((k + 0.5) / bins) * TWO_PI;
      const r0 = r[k - 1], r1 = r[k % bins];
      len[k] = len[k - 1] + Math.hypot(r1 * Math.cos(a1) - r0 * Math.cos(a0), r1 * Math.sin(a1) - r0 * Math.sin(a0));
    }
    out.set(b0 + j, { c: { x: cx[j], z: cz[j] }, len, bins });
  }
  return out;
}

// Arc length of point (x, z) from angle -PI, interpolated between the two nearest bands;
// each band measures the angle around its own (smoothed) center.
function arcAt(outlines, y, x, z, angleOf) {
  const f = y / BAND - 0.5, b0 = Math.floor(f);
  const sample = (b) => {
    let o = outlines.get(b);
    for (let d = 1; !o && d < 8; d++) o = outlines.get(b - d) ?? outlines.get(b + d);
    if (!o) return null;
    const a = angleOf(x, z, o.c);
    const k = ((a + Math.PI) / TWO_PI) * o.bins;
    const i = Math.min(o.bins - 1, Math.floor(k));
    return { s: blend(o.len[i], o.len[i + 1], k - i), total: o.len[o.bins], zero: blend(o.len[o.bins / 2 - 1], o.len[o.bins / 2], 0.5) };
  };
  const A = sample(b0), B = sample(b0 + 1);
  if (!A || !B) return A ?? B;
  // Near the +-PI seam the two bands may land on opposite ends of the loop; unwrap B first.
  if (B.s - A.s > B.total / 2) B.s -= B.total;
  else if (A.s - B.s > B.total / 2) B.s += B.total;
  const k = f - b0;
  return { s: blend(A.s, B.s, k), total: blend(A.total, B.total, k), zero: blend(A.zero, B.zero, k) };
}

const centroid = (pos) => (idx) => {
  let x = 0, z = 0;
  for (const i of idx) { x += pos[i * 3]; z += pos[i * 3 + 2]; }
  return { x: x / idx.length, z: z / idx.length };
};

// Every vertex gets coordinates on all the pieces that could cover it, plus a continuous
// signed distance to the front/back side seam. The shader picks the piece per pixel
// (collar, armhole and cuff boundaries are evaluated from the position itself), so seams
// follow smooth curves instead of the mesh's triangle edges.
//   torso:  (u_front, t_front, u_back, t_back)
//   sleeve: (u, t) on the sleeve of the vertex's side
//   collar: (u, t) on the collar file
//   seam:   > 0 on the front, < 0 on the back
export function computePrintCoords(geometry, fit = FIT) {
  const pos = geometry.getAttribute('position').array;
  const n = pos.length / 3;
  const out = { torso: new Float32Array(n * 4), sleeve: new Float32Array(n * 2), collar: new Float32Array(n * 2), seam: new Float32Array(n) };
  const torso = [], sleeves = { 1: [], [-1]: [] };

  // The outlines are measured from vertices clearly inside each part.
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (isCollar(x, y, z, fit)) continue;
    if (Math.abs(x) > sleeveThreshold(y, fit)) {
      if (y >= fit.cuffTop) sleeves[x > 0 ? 1 : -1].push(i);
    } else {
      torso.push(i);
    }
  }
  const torsoAngle = (x, z, c) => Math.atan2(x - c.x, z - c.z); // 0 faces front, + towards +x
  const torsoOutlines = bandOutlines(pos, torso, 256, centroid(pos), torsoAngle);
  // Sleeves: angle 0 points outward along the arm; the seam sits on the inner side.
  const sleeveAngle = { 1: (x, z, c) => Math.atan2(z - c.z, x - c.x), [-1]: (x, z, c) => Math.atan2(z - c.z, c.x - x) };
  const sleeveOutlines = { 1: bandOutlines(pos, sleeves[1], 128, centroid(pos), sleeveAngle[1]), [-1]: bandOutlines(pos, sleeves[-1], 128, centroid(pos), sleeveAngle[-1]) };

  const c = fit.collar, s = fit.collarStrip;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];

    // Torso: arc length from the front center line, + towards +x.
    const arc = arcAt(torsoOutlines, y, x, z, torsoAngle);
    if (arc) {
      const sFront = arc.s - arc.zero;
      const sBack = sFront > 0 ? arc.total / 2 - sFront : -(arc.total / 2 + sFront);
      // Seen from behind, +x is on the viewer's left.
      out.torso.set([0.5 + sFront / fit.front.width, 1 - (fit.front.top - y) / fit.front.height,
        0.5 - sBack / fit.back.width, 1 - (fit.back.top - y) / fit.back.height], i * 4);
      out.seam[i] = fit.sideSeam * arc.total / 2 - Math.abs(sFront);
    }

    // Sleeve of this side. +x is the wearer's left arm; seen from outside, the front of the
    // arm is on the viewer's left for the left sleeve and on the right for the right one.
    const side = x > 0 ? 1 : -1;
    const sa = arcAt(sleeveOutlines[side], y, x, z, sleeveAngle[side]);
    if (sa) out.sleeve.set([0.5 - (side * (sa.s - sa.zero)) / fit.sleeve.width, 1 - (fit.sleeve.top - y) / fit.sleeve.height], i * 2);


    // Collar: around the neck from the back center; height between neck seam and top edge.
    const u = 0.5 - Math.atan2(x, -(z - c.cz)) / TWO_PI;
    const f = frontness(x, z, c.cz);
    const seam = blend(c.seamBack, c.seamFront, f), top = blend(c.topBack, c.topFront, f);
    const h = Math.min(1, Math.max(0, (y - seam) / (top - seam)));
    out.collar.set([u, 1 - blend(lookup(s.seam, u), lookup(s.top, u), h) / s.h], i * 2);
  }
  return out;
}
