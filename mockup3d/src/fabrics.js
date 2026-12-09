// Procedural fabric weaves as tileable height fields, turned into normal map tiles.

const N = 256;

// Height in [0, 1] for each weave at pixel (x, y) of an N x N tile.
const WEAVES = {
  algodao: (x, y) => {
    // Jersey knit: interlocking V loops in columns.
    const col = (x / N) * 32, row = (y / N) * 40 + (Math.floor(col) % 2) * 0.5;
    const v = Math.abs((col % 1) - 0.5) * 2;
    return 0.55 * (1 - v) + 0.45 * Math.abs(Math.sin(row * Math.PI + v * 1.4));
  },
  dryfit: (x, y) => {
    // Fine mesh of tiny round pores on a smooth base.
    const p = 16, cx = (x % p) - p / 2 + 0.5, cy = ((y + (Math.floor(x / p) % 2) * p / 2) % p) - p / 2 + 0.5;
    return Math.min(1, Math.hypot(cx, cy) / 4.2);
  },
  piquet: (x, y) => {
    // Honeycomb / waffle cells.
    const s = 21.33, u = x / s, v = y / s + (Math.floor(u) % 2) * 0.5;
    const du = Math.abs((u % 1) - 0.5), dv = Math.abs((v % 1) - 0.5);
    return Math.min(1, Math.max(du, dv) * 2.4) ** 2;
  },
  tela: (x, y) => {
    // Open mesh: large round holes with raised ribs.
    const p = 32, cx = (x % p) - p / 2, cy = ((y + (Math.floor(x / p) % 2) * p / 2) % p) - p / 2;
    return 1 - Math.max(0, 1 - Math.hypot(cx, cy) / 11) ** 0.6;
  },
  poliester: (x, y) => {
    // Tight plain weave: alternating over/under threads.
    const t = 8, a = Math.sin((x / t) * Math.PI) ** 2, b = Math.sin((y / t) * Math.PI) ** 2;
    return ((Math.floor(x / t) + Math.floor(y / t)) % 2 ? a : b) * 0.8 + 0.2;
  },
  canelado: (x) => {
    // Rib knit: vertical ribs.
    return Math.sin((x / N) * Math.PI * 32) ** 2;
  },
};

export const FABRIC_LABELS = { algodao: 'Algodão', dryfit: 'Dry-fit', piquet: 'Piquet', tela: 'Tela', poliester: 'Poliéster', canelado: 'Canelado' };

// Height field -> tangent-space normal map canvas (wraps at the edges).
function heightToNormal(h, w, hgt, strength = 2) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = hgt;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, hgt);
  const at = (x, y) => h[((y + hgt) % hgt) * w + ((x + w) % w)];
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) {
    const dx = (at(x + 1, y) - at(x - 1, y)) * strength, dy = (at(x, y + 1) - at(x, y - 1)) * strength;
    const l = Math.hypot(dx, dy, 1), i = (y * w + x) * 4;
    img.data[i] = (-dx / l * 0.5 + 0.5) * 255;
    img.data[i + 1] = (-dy / l * 0.5 + 0.5) * 255;
    img.data[i + 2] = (1 / l * 0.5 + 0.5) * 255;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

const tiles = {};
export function weaveTile(name) {
  if (!tiles[name]) {
    const h = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) h[y * N + x] = WEAVES[name](x, y);
    tiles[name] = heightToNormal(h, N, N);
  }
  return tiles[name];
}

// User texture (any image): its luminance is used as the height field.
export function tileFromImage(img) {
  const s = Math.min(512, img.width, img.height);
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, s, s);
  const d = ctx.getImageData(0, 0, s, s).data, h = new Float32Array(s * s);
  for (let i = 0; i < s * s; i++) h[i] = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) / 255;
  return heightToNormal(h, s, s, 3);
}
