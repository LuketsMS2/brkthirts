// Prepares a CLO 3D export for the studio.
//
// CLO writes every sewing piece as primitives of one "Cloth" mesh: the outside face, the
// inside face and (for most pieces) the thin cut edge, all sharing the piece's UV island in
// one atlas laid out like the flat pattern. This script:
//   1. names each primitive after its piece and role (pc_front, pc_front_inner,
//      pc_front_edge, pc_cuffâ€¦, pc_zipâ€¦, pc_stitchâ€¦) so main.js can map it without guessing;
//   2. compresses the file (meshopt);
//   3. writes src/garment.js: the UV rectangle of each piece (its 2D artboard) and its real
//      size, so the boards keep the true proportions of the pattern;
//   4. writes public/knives/<piece>.png: the cut outline of each piece (red fill on black),
//      rasterized from the UV triangles, for the artboard shapes.
//
// Usage: node scripts/build-garment.mjs "<in.glb>" [out.glb]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [input, output = path.join(root, 'public/models/camisa-manga-longa.glb')] = process.argv.slice(2);
if (!input) throw new Error('Usage: node scripts/build-garment.mjs <in.glb> [out.glb]');

// Metres of fabric per UV unit in CLO's atlas (measured: 3D area / UV area of the front and
// back, ~1.62). Only used for the real size of the 150 dpi verification grid.
let METRES_PER_UV = 1.62;
let PX150_PER_UV = (METRES_PER_UV / 0.0254) * 150;
// Small bleed around each island so edge texels sample inside the artboard.
const BLEED = 0.003;

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(input);
const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];

// ---- Cloth primitives -> pieces ----
const clothNode = doc.getRoot().listNodes().find((n) => n.getName() === 'Cloth' && n.getMesh());
if (!clothNode) throw new Error('No "Cloth" node: is this a CLO export?');
const clothMesh = clothNode.getMesh();

function info(prim) {
  const pos = prim.getAttribute('POSITION'), nrm = prim.getAttribute('NORMAL'), uv = prim.getAttribute('TEXCOORD_0');
  const idx = prim.getIndices().getArray();
  const P = (i) => pos.getElement(i, []);
  let area = 0;
  const c = [0, 0, 0];
  for (let i = 0; i < pos.getCount(); i++) P(i).forEach((v, k) => (c[k] += v / pos.getCount()));
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, d] = [P(idx[t]), P(idx[t + 1]), P(idx[t + 2])];
    const e1 = [0, 1, 2].map((k) => b[k] - a[k]), e2 = [0, 1, 2].map((k) => d[k] - a[k]);
    area += Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
  }
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let i = 0; i < uv.getCount(); i++) {
    const [u, v] = uv.getElement(i, []);
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  // Outward score: normals pointing away from the piece's centre line (torso axis, or the
  // arm axis for sleeves) mark the outside face.
  let out = 0;
  for (let i = 0; i < nrm.getCount(); i++) {
    const p = P(i), n = nrm.getElement(i, []);
    out += Math.sign(n[0] * (p[0] - c[0] * 0.5) + n[2] * (p[2] - c[2] * 0.5));
  }
  return { prim, area, c, uv: { u0, u1, v0, v1 }, out: out / nrm.getCount(), mat: prim.getMaterial()?.getName() ?? '', tris: idx.length / 3 };
}

// Some CLO exports write each piece's UVs in pattern millimetres, centred on the origin, with
// every piece overlapping the others (and the two cuffs identical). Lay those pieces out in a
// 0-1 atlas at true scale (v from the top), so the rest of the pipeline sees a normal atlas.
{
  const cloth = clothMesh.listPrimitives().filter((p) => !/zipper/i.test(p.getMaterial()?.getName() ?? ''));
  const all = cloth.map(info);
  if (all.some((p) => p.uv.u0 < -0.01 || p.uv.u1 > 1.01 || p.uv.v0 < -0.01 || p.uv.v1 > 1.01)) {
    const gk = (p) => [p.uv.u0, p.uv.u1, p.uv.v0, p.uv.v1].map((x) => x.toFixed(2)).join() + (p.c[0] >= 0 ? '+' : '-');
    const gs = new Map();
    for (const p of all) (gs.get(gk(p)) ?? gs.set(gk(p), []).get(gk(p))).push(p);
    const isl = [...gs.values()].map((list) => ({ list, ...list[0].uv, w: list[0].uv.u1 - list[0].uv.u0, h: list[0].uv.v1 - list[0].uv.v0 }));
    // Shelf packing in millimetres, tallest first.
    const GAP = 30, totalArea = isl.reduce((a, b) => a + (b.w + GAP) * (b.h + GAP), 0);
    const rowW = Math.max(Math.sqrt(totalArea) * 1.15, ...isl.map((i) => i.w + GAP));
    let x = GAP, y = GAP, rowH = 0, maxW = 0;
    for (const i of [...isl].sort((a, b) => b.h - a.h)) {
      if (x + i.w + GAP > rowW) { x = GAP; y += rowH + GAP; rowH = 0; }
      i.x = x; i.y = y; x += i.w + GAP; rowH = Math.max(rowH, i.h); maxW = Math.max(maxW, x);
    }
    const s = 1 / Math.max(maxW, y + rowH + GAP);
    const done = new Set();
    for (const i of isl) for (const p of i.list) {
      const uv = p.prim.getAttribute('TEXCOORD_0');
      if (done.has(uv)) continue;
      done.add(uv);
      const a = uv.getArray().slice();
      // The pattern v already runs from the top, like the atlas.
      for (let k = 0; k < a.length; k += 2) { a[k] = (i.x + a[k] - i.u0) * s; a[k + 1] = (i.y + a[k + 1] - i.v0) * s; }
      uv.setArray(a);
    }
    METRES_PER_UV = 0.001 / s;
    PX150_PER_UV = (METRES_PER_UV / 0.0254) * 150;
    console.log(`UVs in pattern mm: packed ${isl.length} pieces into a 0-1 atlas (${(1 / s / 10).toFixed(0)} cm across)`);
  }
}

const prims = clothMesh.listPrimitives().map(info);
const key = (r) => [r.u0, r.u1, r.v0, r.v1].map((x) => x.toFixed(4)).join();
const groups = new Map();
for (const p of prims) {
  if (/zipper/i.test(p.mat)) continue;
  const k = key(p.uv);
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(p);
}
const pieces = [...groups.values()].map((list) => {
  list.sort((a, b) => b.area - a.area);
  const faces = list.slice(0, 2).sort((a, b) => b.out - a.out);
  return { outer: faces[0], inner: faces[1], edges: list.slice(2), area: faces[0].area, uv: faces[0].uv, c: faces[0].c };
});
pieces.sort((a, b) => b.area - a.area);
const big = pieces.slice(0, 4);
const sleeves = [...big].sort((a, b) => Math.abs(b.c[0]) - Math.abs(a.c[0])).slice(0, 2);
const torso = big.filter((p) => !sleeves.includes(p));
const [front, back] = torso[0].c[2] > torso[1].c[2] ? torso : [torso[1], torso[0]];
// "Left"/"right" are the wearer's: the left sleeve is on +x.
const [sleeveLeft, sleeveRight] = sleeves[0].c[0] > 0 ? sleeves : [sleeves[1], sleeves[0]];
const rest = pieces.slice(4);
const collar = rest.reduce((a, b) => (b.c[1] > a.c[1] ? b : a));
const cuffs = rest.filter((p) => p !== collar);
const named = { front, back, sleeve_left: sleeveLeft, sleeve_right: sleeveRight, collar };
console.log('pieces:', Object.entries(named).map(([k, p]) => `${k} uv=${key(p.uv)}`).join('\n  '), `\n  cuffs: ${cuffs.length}`);

// Every primitive gets its own node, named after its role.
function attach(prim, name) {
  const mesh = doc.createMesh(name).addPrimitive(prim);
  clothNode.addChild(doc.createNode(name).setMesh(mesh));
}
for (const [k, p] of Object.entries(named)) {
  attach(p.outer.prim, `pc_${k}`);
  attach(p.inner.prim, `pc_${k}_inner`);
  p.edges.forEach((e, i) => attach(e.prim, `pc_${k}_edge${i ? i : ''}`));
}
cuffs.forEach((p, i) => [p.outer, p.inner, ...p.edges].forEach((q, j) => attach(q.prim, `pc_cuff${i}_${j}`)));
prims.filter((p) => /zipper/i.test(p.mat)).forEach((p, i) => attach(p.prim, `pc_zip_tape${i}`));
clothNode.setMesh(null);
clothMesh.dispose();

// Hardware and stitches under the cloth node.
for (const n of doc.getRoot().listNodes()) {
  const m = n.getMesh();
  if (!m || n.getName().startsWith('pc_')) continue;
  const mname = m.getName() || n.getName() || '';
  n.setName(/topstitch/i.test(mname) ? `pc_stitch_${n.getName() || mname}` : `pc_zip_${n.getName() || mname}`);
}

// @gltf-transform/functions is not used: it loads sharp, which fails on this machine.
// Meshopt still compresses the float data losslessly.
for (const m of doc.getRoot().listMaterials()) if (!m.listParents().some((p) => p.propertyType === 'Primitive')) m.dispose();
doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });
await io.write(output, doc);
console.log(`model: ${path.relative(root, output)} ${(fs.statSync(output).size / 1e6).toFixed(1)} MB (from ${(fs.statSync(input).size / 1e6).toFixed(1)} MB)`);

// ---- Artboards (src/garment.js) ----
const rects = {}, sizes = {};
for (const [k, p] of Object.entries(named)) {
  const r = p.uv;
  rects[k] = { u0: r.u0 - BLEED, u1: r.u1 + BLEED, v0: r.v0 - BLEED, v1: r.v1 + BLEED };
  const du = rects[k].u1 - rects[k].u0, dv = rects[k].v1 - rects[k].v0;
  // Canvas: 2048 px on the long side, the island's own proportions.
  const s = 2048 / Math.max(du, dv);
  sizes[k] = { w: Math.round(du * s), h: Math.round(dv * s), fileW: Math.round(du * PX150_PER_UV), fileH: Math.round(dv * PX150_PER_UV) };
}
const js = `// Generated by scripts/build-garment.mjs from "${path.basename(input)}": do not edit by hand.
// UV rectangle of each sewing piece in the CLO atlas (v from the top, like the image) and
// its artboard size: canvas pixels (2048 on the long side) and size in the 150 dpi file.
export const GARMENT_URL = 'models/${path.basename(output)}';
export const GARMENT_RECTS = ${JSON.stringify(rects, (k, v) => (typeof v === 'number' ? +v.toFixed(5) : v), 2)};
export const GARMENT_SIZES = ${JSON.stringify(sizes, null, 2)};
`;
fs.writeFileSync(path.join(root, 'src/garment.js'), js);

// ---- Cut outlines (public/knives) ----
function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type), len = Buffer.alloc(4), c = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    c.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const KNIFE = 768; // long side, px
for (const [k, p] of Object.entries(named)) {
  const r = rects[k], du = r.u1 - r.u0, dv = r.v1 - r.v0, s = KNIFE / Math.max(du, dv);
  const w = Math.round(du * s), h = Math.round(dv * s);
  const rgb = Buffer.alloc(w * h * 3);
  const uv = p.outer.prim.getAttribute('TEXCOORD_0'), idx = p.outer.prim.getIndices().getArray();
  const pt = (i) => { const [u, v] = uv.getElement(i, []); return [(u - r.u0) * s, (v - r.v0) * s]; };
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, c] = [pt(idx[t]), pt(idx[t + 1]), pt(idx[t + 2])];
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    const e = (p0, p1, x, y) => (p1[0] - p0[0]) * (y - p0[1]) - (p1[1] - p0[1]) * (x - p0[0]);
    const area = e(a, b, c[0], c[1]);
    if (!area) continue;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + 0.5, py = y + 0.5;
      const w0 = e(b, c, px, py) / area, w1 = e(c, a, px, py) / area, w2 = e(a, b, px, py) / area;
      if (w0 >= -0.02 && w1 >= -0.02 && w2 >= -0.02) rgb[(y * w + x) * 3] = 255;
    }
  }
  fs.writeFileSync(path.join(root, `public/knives/${k}.png`), png(w, h, rgb));
}
console.log('artboards: src/garment.js, knives: public/knives/{' + Object.keys(named).join(',') + '}.png');
