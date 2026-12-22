import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import JSZip from 'jszip';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { computePrintCoords, FIT } from './unwrap.js';
import { computeUvPanels, UV_PANEL } from './uvpanels.js';
import { FABRIC_LABELS, weaveTile, tileFromImage } from './fabrics.js';
import { GARMENT_URL, GARMENT_RECTS, GARMENT_SIZES } from './garment.js';
// Canvas per pattern piece: the piece's UV island in the modeler's CLO atlas (garment.js,
// made by scripts/build-garment.mjs), so art laid out on the modeler's UV template lands
// exactly where it does on the garment.
// "Left"/"right" are the wearer's: Manga E is on the viewer's right in the front view.
const PART_LABELS = { front: 'Frente', back: 'Costas', sleeve_left: 'Manga E', sleeve_right: 'Manga D', collar: 'Gola EXT', collar_inner: 'Gola INT' };
// The outside and the inside of the collar are independent artboards of the same size.
const SIZES = { ...GARMENT_SIZES, collar_inner: GARMENT_SIZES.collar };
const isCollar = (key) => key === 'collar' || key === 'collar_inner';
const PARTS = Object.entries(PART_LABELS).map(([key, label]) => ({ key, label, w: SIZES[key].w, h: SIZES[key].h }));
// Built-in garment: the CLO export, with every sewing piece named (pc_front, pc_front_inner…).
// Other GLBs can still be uploaded: UV pieces (uvpanels.js) or calibrated projection (unwrap.js).
const MODELS = {
  mangaLonga: { label: 'Camisa manga longa (CLO)', url: GARMENT_URL },
};
const DEFAULT_MODEL = MODELS.mangaLonga.url;
// Pattern canvas aspects (width / height) used to fit UV pieces without distortion.
const UV_ASPECTS = Object.fromEntries(PARTS.map((p) => [{ sleeve_left: 'sleeveLeft', sleeve_right: 'sleeveRight' }[p.key] ?? p.key, p.w / p.h]));

// Camera presets: direction from the target, distance factor and target height offset
// (both relative to the model height).
const PRESETS = {
  hero: { label: 'Destaque', dir: [0, 0.03, 1], dist: 1, lift: 0 },
  chest: { label: 'Peito', dir: [0, 0.05, 1], dist: 0.62, lift: 0.14 },
  side: { label: 'Lado', dir: [1, 0.03, 0], dist: 1, lift: 0 },
  back: { label: 'Costas', dir: [0, 0.03, -1], dist: 1, lift: 0 },
  low: { label: 'De baixo', dir: [0, -0.4, 1], dist: 1.05, lift: 0.04 },
  threeq: { label: '3/4', dir: [0.75, 0.12, 0.85], dist: 1, lift: 0 },
  backThreeq: { label: '3/4 costas', dir: [-0.75, 0.12, -0.85], dist: 1, lift: 0 },
  detail: { label: 'Detalhe', dir: [0.45, 0.18, 0.8], dist: 0.48, lift: 0.16 },
};
const FORMATS = { square: [1600, 1600], wide: [1920, 1080], mobile: [1080, 1920] };
const VIDEO_FORMATS = { square: [1080, 1080], wide: [1280, 720], mobile: [720, 1280] };

// ---------- Renderer / scene ----------
const container = document.getElementById('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
// Neutral (Khronos PBR Neutral) keeps the picked fabric colors; ACES shifted and desaturated them.
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// On screen the garment floats over the page's glass background (no scene background) until
// a background color or image is picked; photos and videos always get a solid background.
const bgColor = new THREE.Color('#111113');
let bgImage = null;
let customBg = false;
scene.background = null;
const exportBackground = () => bgImage ?? bgColor;
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
camera.position.set(0, 0.1, 3.6);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0, 0);
controls.enableDamping = true;
// Slower, damped orbit: the garment turns gently under the mouse or finger.
controls.dampingFactor = 0.06;
controls.rotateSpeed = 0.65;
controls.zoomSpeed = 0.65;
controls.minDistance = 0.8;
controls.maxDistance = 7;

// OrbitControls only ends a drag on pointerup/pointercancel. When the button is released
// outside the window, the capture is lost, or the tab loses focus, that event never comes
// and the drag stays "stuck": the garment keeps turning on plain hover. End it whenever the
// browser says no button is held anymore.
{
  const el = renderer.domElement;
  const release = el.releasePointerCapture.bind(el);
  // Ending a drag by hand must not throw for a pointer the browser already released.
  el.releasePointerCapture = (id) => el.hasPointerCapture(id) && release(id);
  const endOrbitDrag = () => {
    for (const id of [...controls._pointers]) controls._onPointerUp({ pointerId: id, pointerType: 'mouse' });
  };
  el.addEventListener('lostpointercapture', endOrbitDrag);
  // Registered before OrbitControls' own move handler (added on pointerdown), so a stale
  // drag ends before it can turn the camera.
  el.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' && e.buttons === 0 && controls._pointers.length) endOrbitDrag();
  });
  window.addEventListener('blur', endOrbitDrag);
  document.addEventListener('visibilitychange', () => document.hidden && endOrbitDrag());
}

// Light levels are balanced so a front-facing panel renders close to the picked color
// (total irradiance ~1); stronger lights washed every color out.
scene.environmentIntensity = 0.55;
const key = new THREE.DirectionalLight(0xffffff, 0.9);
key.position.set(2, 3, 3);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.radius = 6;
key.shadow.bias = -0.0005;
scene.add(key);
const rim = new THREE.DirectionalLight(0xffffff, 0.3);
rim.position.set(-3, 2, -3);
scene.add(rim);
const hemi = new THREE.HemisphereLight(0xffffff, 0x99928a, 0.15);
scene.add(hemi);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.ShadowMaterial({ opacity: 0.18 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// The model sits inside a rig so motion modes never fight with the model's own fit transform.
const rig = new THREE.Group();
scene.add(rig);

// Floating dust particles around the garment.
const particles = (() => {
  const count = 350, pos = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 4;
    pos[i * 3 + 1] = Math.random() * 3.2;
    pos[i * 3 + 2] = (Math.random() - 0.5) * 4;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const pts = new THREE.Points(geo, new THREE.PointsMaterial({ size: 0.012, color: 0xffffff, transparent: true, opacity: 0.7, depthWrite: false }));
  pts.visible = true; // on by default (switch in Cena)
  scene.add(pts);
  return pts;
})();

// ---------- Fabric material ----------
function makeKnitNormalMap() {
  // Small tileable jersey-knit height pattern converted to a normal map.
  const n = 256, c = document.createElement('canvas');
  c.width = c.height = n;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(n, n);
  const h = (x, y) => {
    const loop = Math.abs(Math.sin((x / n) * Math.PI * 64)) * 0.6 + Math.abs(Math.sin((y / n) * Math.PI * 48 + (x % 8 < 4 ? 0.8 : 0))) * 0.4;
    return loop + (Math.sin(x * 12.9898 + y * 78.233) * 43758.5453 % 1) * 0.15;
  };
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const dx = h((x + 1) % n, y) - h((x - 1 + n) % n, y);
    const dy = h(x, (y + 1) % n) - h(x, (y - 1 + n) % n);
    const v = new THREE.Vector3(-dx, -dy, 2).normalize();
    const i = (y * n + x) * 4;
    img.data[i] = (v.x * 0.5 + 0.5) * 255;
    img.data[i + 1] = (v.y * 0.5 + 0.5) * 255;
    img.data[i + 2] = (v.z * 0.5 + 0.5) * 255;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(30, 30);
  return t;
}
const knitNormal = makeKnitNormalMap();

const state = {
  fabricColor: '#f4f4f2', collarColor: '#f4f4f2',
  motion: 'static', speed: 1, panel: 'front', recording: null,
};
const parts = {};

// Shared by every fabric material: the inner color on back faces.
const fabricUniforms = {
  uInner: { value: new THREE.Color('#dcdad6') },
};

function patchFabric(shader, projectBody) {
  Object.assign(shader.uniforms, fabricUniforms);
  shader.vertexShader = `
    varying vec3 vObjPos;
    varying vec3 vObjNormal;
  ` + shader.vertexShader.replace('#include <begin_vertex>', `
    #include <begin_vertex>
    vObjPos = position;
    vObjNormal = normal;
  `);
  shader.fragmentShader = `
    uniform vec3 uInner;
    varying vec3 vObjPos;
    varying vec3 vObjNormal;
  ` + shader.fragmentShader.replace('#include <map_fragment>', `
    bool studioKeepBack = false;
    ${projectBody ?? '#include <map_fragment>'}
    if (!gl_FrontFacing && !studioKeepBack) diffuseColor.rgb = uInner;
  `);
}

function makeFabric(map) {
  const m = new THREE.MeshPhysicalMaterial({
    map,
    roughness: 0.88,
    metalness: 0,
    // Cotton barely reflects; the default specular added a grey veil over dark colors.
    specularIntensity: 0.35,
    // A full white sheen washed dark fabrics out to grey; keep just a soft rim.
    sheen: 0.2,
    sheenRoughness: 0.8,
    sheenColor: new THREE.Color(0xffffff),
    normalMap: knitNormal,
    normalScale: new THREE.Vector2(0.35, 0.35),
    side: THREE.DoubleSide,
  });
  m.onBeforeCompile = (shader) => patchFabric(shader);
  return m;
}

for (const p of PARTS) {
  const canvas = document.createElement('canvas');
  canvas.width = p.w;
  canvas.height = p.h;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  parts[p.key] = { ...p, canvas, tex, layers: [], sel: null, material: makeFabric(tex) };
}
const plainMat = makeFabric(null);

// Single-mesh shirts (like the default model) have no per-panel UVs, so unwrap.js gives
// every vertex its pattern piece and position on that piece (aPrint); the shader just
// samples the matching canvas. Outside a piece's artwork the plain fabric color shows.
const projUniforms = {
  uFront: { value: parts.front.tex },
  uBack: { value: parts.back.tex },
  uSleeveL: { value: parts.sleeve_left.tex },
  uSleeveR: { value: parts.sleeve_right.tex },
  uCollarTex: { value: parts.collar.tex },
  uCollarInTex: { value: parts.collar_inner.tex },
  uCollarInner: { value: FIT.collarStrip.innerOffset / FIT.collarStrip.h },
  uFabric: { value: new THREE.Color(state.fabricColor) },
  uCollarColor: { value: new THREE.Color(state.collarColor) },
  // Rib cuffs are always black, not printed.
  uCuff: { value: new THREE.Color('#111111') },
  uCuffTop: { value: -1 },
};
// Shared fragment declarations for the printed materials: pattern canvases.
const PRINT_GLSL = `
    uniform sampler2D uFront, uBack, uSleeveL, uSleeveR, uCollarTex, uCollarInTex;
    uniform float uCollarInner, uCuffTop;
    uniform vec3 uFabric, uCuff, uCollarColor;
    varying vec3 vObjPos;
    varying vec3 vObjNormal;

`;

const projectedMat = makeFabric(null);
projectedMat.defines = { USE_UV: '' };
projectedMat.onBeforeCompile = (shader) => {
  Object.assign(shader.uniforms, projUniforms);
  // Region boundaries are evaluated per pixel with the same curves as unwrap.js, and each
  // one is blended over about a pixel (fwidth), so seams are smooth, anti-aliased lines
  // instead of following the triangles of the mesh.
  const f = (v) => v.toFixed(5);
  const C = FIT.collar;
  patchFabric(shader, `
    vec3 op = vObjPos;

    // Front / back: continuous signed distance to the side seam.
    vec4 cFront = texture2D(uFront, vTorso.xy);
    vec4 cBack = texture2D(uBack, vTorso.zw);
    float aaSeam = max(fwidth(vSeam), 1e-5);
    vec4 tc = mix(cBack, cFront, smoothstep(-aaSeam, aaSeam, vSeam));

    // Sleeves (with the rib cuff below the cuff line) beyond the armhole curve.
    float armT = clamp((op.y - ${f(FIT.armpit.y)}) / ${f(FIT.shoulder.y - FIT.armpit.y)}, 0.0, 1.0);
    float dSleeve = abs(op.x) - (${f(FIT.armpit.x)} + ${f(FIT.shoulder.x - FIT.armpit.x)} * pow(armT, 1.5));
    vec4 cSleeve = op.x > 0.0 ? texture2D(uSleeveL, vSleeve) : texture2D(uSleeveR, vSleeve);
    float dCuff = dot(vec2(op.y - ${f(FIT.cuffSeam.y)}, op.z - ${f(FIT.cuffSeam.z)}), normalize(vec2(${f(FIT.cuffSeam.normal[1])}, ${f(FIT.cuffSeam.normal[2])})));
    float aaCuff = max(fwidth(dCuff), 1e-5);
    cSleeve = mix(vec4(uCuff, 1.0), cSleeve, smoothstep(-aaCuff, aaCuff, dCuff));
    float aaSleeve = max(fwidth(dSleeve), 1e-5);
    tc = mix(tc, cSleeve, smoothstep(-aaSleeve, aaSleeve, dSleeve));

    // Standing collar: above the neck seam and inside the neck footprint. Outer strip
    // outside, inner strip (lower in the file) inside.
    float front01 = (1.0 - cos(atan(op.x, -(op.z - ${f(C.cz)})))) * 0.5;
    float dNeck = op.y - mix(${f(C.seamBack)}, ${f(C.seamFront)}, front01);
    float dRing = 1.15 - (pow(op.x / ${f(C.rx)}, 2.0) + pow((op.z - ${f(C.cz)}) / ${f(C.rz)}, 2.0));
    float aaNeck = max(fwidth(dNeck), 1e-5), aaRing = max(fwidth(dRing), 1e-5);
    float collarMask = smoothstep(-aaNeck, aaNeck, dNeck) * smoothstep(-aaRing, aaRing, dRing);
    vec2 pc = vCollar;
    if (!gl_FrontFacing) pc.y -= uCollarInner;
    vec4 cCollar = texture2D(uCollarTex, pc);
    // Collar strips show plain fabric outside their shape; body pieces bleed their edge
    // pixels past the pattern (clamp-to-edge), like real sublimation files.
    if (any(lessThan(pc, vec2(0.0))) || any(greaterThan(pc, vec2(1.0)))) cCollar = vec4(uFabric, 1.0);
    tc = mix(tc, cCollar, collarMask);
    studioKeepBack = collarMask > 0.5;

    diffuseColor *= tc;
  `);
  shader.vertexShader = `
    attribute vec4 aTorso;
    attribute vec2 aSleeve;
    attribute vec2 aCollar;
    attribute float aSeam;
    varying vec4 vTorso;
    varying vec2 vSleeve;
    varying vec2 vCollar;
    varying float vSeam;
  ` + shader.vertexShader.replace('vObjNormal = normal;', 'vObjNormal = normal;\n    vTorso = aTorso;\n    vSleeve = aSleeve;\n    vCollar = aCollar;\n    vSeam = aSeam;');
  shader.fragmentShader = `
    varying vec4 vTorso;
    varying vec2 vSleeve;
    varying vec2 vCollar;
    varying float vSeam;
  ` + PRINT_GLSL + shader.fragmentShader.replace(/varying vec3 vObjPos;\s*varying vec3 vObjNormal;/, '');
};

// Models whose UVs are laid out as sewing pieces (see uvpanels.js): each vertex carries its
// pattern canvas and coordinates, so seams are the model's real seams.
const uvMat = makeFabric(null);
uvMat.onBeforeCompile = (shader) => {
  Object.assign(shader.uniforms, projUniforms);
  patchFabric(shader, `
    int panel = int(vUvPanel + 0.5);
    vec2 pc = vPC;
    vec4 tc;
    if (panel == ${UV_PANEL.front}) tc = texture2D(uFront, pc);
    else if (panel == ${UV_PANEL.back}) tc = texture2D(uBack, pc);
    else if (panel == ${UV_PANEL.sleeveLeft} || panel == ${UV_PANEL.sleeveRight}) {
      tc = panel == ${UV_PANEL.sleeveLeft} ? texture2D(uSleeveL, pc) : texture2D(uSleeveR, pc);
      // Rib cuff at the end of the sleeve: solid black, cut per pixel (anti-aliased).
      float dCuffQ = vObjPos.y - uCuffTop;
      float aaQ = max(fwidth(dCuffQ), 1e-5);
      float cuffK = 1.0 - smoothstep(-aaQ, aaQ, dCuffQ);
      if (cuffK > 0.5) studioKeepBack = true;
      tc = mix(tc, vec4(uCuff, 1.0), cuffK);
    }
    else if (panel == ${UV_PANEL.collar}) {
      // In this CLO export the collar's "outer" primitive faces the neck: it shows the
      // "Gola interna" artboard (and pc_collar_inner, the outside, shows "Gola externa").
      studioKeepBack = true;
      bool outC = any(lessThan(pc, vec2(0.0))) || any(greaterThan(pc, vec2(1.0)));
      tc = outC ? vec4(uFabric, 1.0) : texture2D(uCollarInTex, pc);
    } else if (panel == ${UV_PANEL.inner}) {
      // Inside face of a piece (CLO models): the inner color, never printed.
      studioKeepBack = true;
      tc = vec4(uInner, 1.0);
    } else if (panel == ${UV_PANEL.thread}) {
      // Topstitch thread: the fabric color.
      studioKeepBack = true;
      tc = vec4(uFabric, 1.0);
    } else if (panel == ${UV_PANEL.collarInner}) {
      // The collar's outside face (see above): the "Gola externa" artboard.
      studioKeepBack = true;
      bool outI = any(lessThan(pc, vec2(0.0))) || any(greaterThan(pc, vec2(1.0)));
      tc = outI ? vec4(uFabric, 1.0) : texture2D(uCollarTex, pc);
    } else {
      // Rib cuffs and zipper: plain black inside and out, never printed or recolored.
      studioKeepBack = true;
      tc = vec4(uCuff, 1.0);
    }
    diffuseColor *= tc;
  `);
  shader.vertexShader = `
    attribute float aUvPanel;
    attribute vec2 aPC;
    varying float vUvPanel;
    varying vec2 vPC;
  ` + shader.vertexShader.replace('vObjNormal = normal;', 'vObjNormal = normal;\n    vUvPanel = aUvPanel;\n    vPC = aPC;');
  shader.fragmentShader = `
    varying float vUvPanel;
    varying vec2 vPC;
  ` + PRINT_GLSL + shader.fragmentShader.replace(/varying vec3 vObjPos;\s*varying vec3 vObjNormal;/, '');
};

// ---------- 2D compositing ----------
// Real size of one canvas pixel, in pixels of the 150 dpi production file. Used to keep art at the same printed size when it
// moves or is copied between pieces, and to lay the board out at true relative scale.
const PHYS = Object.fromEntries(PARTS.map((p) => [p.key, SIZES[p.key].fileW / p.w]));
const SCALE = { min: 0.02, max: 8 };
const clampScale = (v) => Math.min(SCALE.max, Math.max(SCALE.min, v));

// Base fit of a layer on its piece: "cover" = full sublimation of the pattern piece;
// "logo" = placed print. layer.scale multiplies it.
function layerFit(part, l) {
  const W = part.canvas.width, H = part.canvas.height, img = l.img;
  // A placed print starts at 40% of the piece (80% of the thin collar strips).
  const logo = isCollar(part.key) ? 0.8 : 0.4;
  return l.mode === 'cover' ? Math.max(W / img.width, H / img.height) : Math.min(W / img.width, H / img.height) * logo;
}

// Layer transform in canvas pixels. sx/sy stretch the image off its own ratio (side handles).
function layerFrame(part, l) {
  const W = part.canvas.width, H = part.canvas.height;
  const s = layerFit(part, l) * l.scale;
  return {
    cx: W / 2 + l.x * W, cy: H / 2 - l.y * H,
    w: l.img.width * s * (l.sx ?? 1), h: l.img.height * s * (l.sy ?? 1),
    rot: (l.rot * Math.PI) / 180,
  };
}

function drawLayer(ctx, part, l) {
  const f = layerFrame(part, l);
  ctx.save();
  ctx.translate(f.cx, f.cy);
  ctx.rotate(f.rot);
  ctx.drawImage(l.img, -f.w / 2, -f.h / 2, f.w, f.h);
  ctx.restore();
}

const partColor = (part) => part.color ?? (isCollar(part.key) ? state.collarColor : state.fabricColor);

// Pieces are re-baked at most once per frame: a drag that changes a piece on every pointer
// move only redraws its canvas (and uploads its texture) when the frame is drawn.
const dirtyParts = new Set();
function redraw(part) {
  dirtyParts.add(part);
  drawEditor();
}
function flushBakes() {
  for (const part of dirtyParts) bake(part);
  dirtyParts.clear();
}
function bake(part) {
  const ctx = part.canvas.getContext('2d');
  ctx.fillStyle = partColor(part);
  ctx.fillRect(0, 0, part.canvas.width, part.canvas.height);
  ctx.imageSmoothingQuality = 'high';
  for (const l of part.layers) if (!l.hidden) drawLayer(ctx, part, l);
  part.tex.needsUpdate = true;
}

function redrawAll() {
  plainMat.color.set(state.collarColor);
  PARTS.forEach((p) => redraw(parts[p.key]));
}

// ---------- Model ----------
let model = null;
let modelHeight = 2.6;
let modelWidth = 1.5;
const projectedMeshes = [];

// Meshes named after a pattern piece use their own UVs; anything else gets the projection.
function setModel(root, name) {
  if (model) rig.remove(model);
  model = root;
  projectedMeshes.length = 0;
  const box = new THREE.Box3().setFromObject(model);
  model.scale.setScalar(2.6 / box.getSize(new THREE.Vector3()).y);
  box.setFromObject(model);
  const c = box.getCenter(new THREE.Vector3());
  model.position.sub(new THREE.Vector3(c.x, box.min.y, c.z));
  modelHeight = box.max.y - box.min.y;
  modelWidth = Math.max(box.max.x - box.min.x, box.max.z - box.min.z);
  // CLO garments (scripts/build-garment.mjs) name every primitive after its sewing piece.
  let atlas = false;
  model.traverse((o) => o.isMesh && o.name.startsWith('pc_') && (atlas = true));
  model.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = o.receiveShadow = true;
    // The projection works in mesh space, so bake the node transform
    // (Z-up rotation, and the dequantization scale/offset of meshopt-compressed files)
    // into float geometry.
    for (const name of ['position', 'normal']) {
      const a = o.geometry.getAttribute(name);
      if (a && (a.normalized || !(a.array instanceof Float32Array))) {
        const f = new Float32Array(a.count * 3);
        for (let i = 0; i < a.count; i++) f.set([a.getX(i), a.getY(i), a.getZ(i)], i * 3);
        o.geometry.setAttribute(name, new THREE.BufferAttribute(f, 3));
      }
    }
    o.updateMatrix();
    o.geometry.applyMatrix4(o.matrix);
    o.geometry.computeBoundingBox();
    o.geometry.computeBoundingSphere();
    o.position.set(0, 0, 0);
    o.quaternion.identity();
    o.scale.set(1, 1, 1);
    if (atlas) {
      setAtlasAttributes(o);
      o.material = uvMat;
      return;
    }
    // Prefer the model's own baked wrinkles over the generic knit pattern.
    const own = o.material;
    if (own.normalMap) {
      projectedMat.normalMap = own.normalMap;
      projectedMat.normalScale.set(1, 1);
      projectedMat.roughnessMap = own.roughnessMap;
    } else {
      projectedMat.normalMap = knitNormal;
      projectedMat.normalScale.set(0.35, 0.35);
      projectedMat.roughnessMap = null;
    }
    projectedMat.needsUpdate = true;
    const name = o.name.toLowerCase();
    const k = PARTS.find((p) => name.includes(p.key));
    o.material = k ? parts[k.key].material : name.includes('collar') ? plainMat : projectedMat;
    if (o.material === projectedMat) {
      // Prefer the model's own sewing-piece UVs; fall back to the calibrated projection.
      const uvp = computeUvPanels(o.geometry, UV_ASPECTS);
      if (uvp) {
        o.geometry.setAttribute('aUvPanel', new THREE.BufferAttribute(uvp.panel, 1));
        o.geometry.setAttribute('aPC', new THREE.BufferAttribute(uvp.pc, 2));
        projUniforms.uCuffTop.value = uvp.cuffTop;
        o.material = uvMat;
      } else {
        setPrintAttributes(o.geometry);
        projectedMeshes.push(o);
      }
    }
  });
  // The CLO cuffs are their own pieces, so no cuff line cuts the sleeves.
  if (atlas) projUniforms.uCuffTop.value = -1e6;
  rig.add(model);
  // Remember each material's own relief so "Padrão" can restore it, then re-apply the weave.
  projectedMat.userData.defaultRelief = { map: projectedMat.normalMap, scale: projectedMat.normalScale.clone() };
  uvMat.userData.defaultRelief = { map: knitNormal, scale: new THREE.Vector2(0.35, 0.35) };
  if (typeof applyFabric === 'function') applyFabric();
  goToPreset('hero', true);
  updateModelCard(name);
}

// CLO pieces: the outside face samples its pattern canvas through the piece's rectangle in
// the UV atlas (canvas top = top of the island, as in the modeler's UV template); inside
// faces, cuffs, zipper and stitches get flat colors. The atlas UVs stay for the fabric weave,
// which so has the same density on every piece.
const ATLAS_PANEL = { front: UV_PANEL.front, back: UV_PANEL.back, sleeve_left: UV_PANEL.sleeveLeft, sleeve_right: UV_PANEL.sleeveRight, collar: UV_PANEL.collar };
function setAtlasAttributes(o) {
  const g = o.geometry, n = g.getAttribute('position').count;
  const m = /^pc_(front|back|sleeve_left|sleeve_right|collar)(_inner)?/.exec(o.name);
  let id = UV_PANEL.solid;
  if (m) id = m[2] ? (m[1] === 'collar' ? UV_PANEL.collarInner : UV_PANEL.inner) : ATLAS_PANEL[m[1]];
  else if (o.name.startsWith('pc_stitch')) id = UV_PANEL.thread;
  const panel = new Float32Array(n).fill(id), pc = new Float32Array(n * 2).fill(0.5);
  // The collar's inside face shares the outside UV island; seen from inside it is mirrored.
  const collarIn = !!m && !!m[2] && m[1] === 'collar';
  const uv = g.getAttribute('uv'), r = m && (!m[2] || collarIn) ? GARMENT_RECTS[m[1]] : null;
  if (r && uv) {
    for (let i = 0; i < n; i++) {
      const u = (uv.getX(i) - r.u0) / (r.u1 - r.u0);
      const v = 1 - (uv.getY(i) - r.v0) / (r.v1 - r.v0);
      // The collar's island lies mirrored in the CLO atlas, and its two faces are seen from
      // opposite sides: flip u so prints read the right way on both collar boards.
      const pu = m[1] === 'collar' ? 1 - u : u;
      pc[i * 2] = collarIn ? 1 - pu : pu;
      pc[i * 2 + 1] = v;
    }
  }
  g.setAttribute('aUvPanel', new THREE.BufferAttribute(panel, 1));
  g.setAttribute('aPC', new THREE.BufferAttribute(pc, 2));
  if (!uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
}

// The header shows the product (Master Longa · XTEC Pro); only a user-uploaded GLB renames it.
function updateModelCard(name) {
  const builtIn = Object.values(MODELS).some((m) => m.url === name);
  if (!builtIn && name) document.getElementById('modelName').textContent = name;
}

// Share of the pattern pieces that already carry artwork, and the 3-step guide.
function updateCoverage() {
  const all = PARTS.map((p) => parts[p.key].layers.filter((l) => !l.hidden).length);
  const pct = Math.round((all.filter((n) => n > 0).length / PARTS.length) * 100);
  document.getElementById('statCoverPct').textContent = `${pct}%`;
  document.getElementById('statCover').style.width = `${pct}%`;
  document.querySelector('.board-hint').hidden = pct > 0;
  document.getElementById('step1').classList.add('done');
  document.getElementById('step2').classList.toggle('done', pct > 0);
  document.getElementById('step3').classList.toggle('active', pct > 0);
}

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

// Loading card over the 3D view: download, mapping of the pieces, shader compile. A failed
// load says so and offers a retry instead of leaving an empty view.
const loadCard = document.getElementById('loader3d');
const STAGE_TEXT = { pending: 'na fila', loading: 'carregando', ready: 'pronto', failed: 'indisponível' };
function setStage(name, status, pct) {
  const li = loadCard.querySelector(`[data-stage=${name}]`);
  li.dataset.status = status;
  li.querySelector('em').textContent = pct != null && status === 'loading' ? `${pct}%` : STAGE_TEXT[status];
  const done = [...loadCard.querySelectorAll('[data-stage]')].filter((x) => x.dataset.status === 'ready').length;
  loadCard.querySelector('.bar i').style.width = `${(done / 3) * 100}%`;
}
let loadSeq = 0;
function loadModel(url, name = url, onDone) {
  const seq = ++loadSeq;
  loadCard.hidden = false;
  loadCard.classList.remove('failed');
  setStage('model', 'loading', 0);
  setStage('pieces', 'pending');
  setStage('materials', 'pending');
  loader.load(url, async (gltf) => {
    if (seq !== loadSeq) return;
    setStage('model', 'ready');
    setStage('pieces', 'loading');
    await new Promise(requestAnimationFrame);
    setModel(gltf.scene, name);
    setStage('pieces', 'ready');
    setStage('materials', 'loading');
    flushBakes();
    try {
      await renderer.compileAsync(scene, camera);
    } catch { /* compiled on first render instead */ }
    if (seq !== loadSeq) return;
    setStage('materials', 'ready');
    setTimeout(() => seq === loadSeq && (loadCard.hidden = true), 350);
    onDone?.();
  }, (e) => {
    if (seq === loadSeq && e.total) setStage('model', 'loading', Math.round((e.loaded / e.total) * 100));
  }, () => {
    if (seq !== loadSeq) return;
    setStage('model', 'failed');
    loadCard.classList.add('failed');
    loadCard.querySelector('.retry').onclick = () => loadModel(url, name, onDone);
  });
}
loadModel(DEFAULT_MODEL);

function setPrintAttributes(geometry) {
  const p = computePrintCoords(geometry);
  geometry.setAttribute('aTorso', new THREE.BufferAttribute(p.torso, 4));
  geometry.setAttribute('aSleeve', new THREE.BufferAttribute(p.sleeve, 2));
  geometry.setAttribute('aCollar', new THREE.BufferAttribute(p.collar, 2));
  geometry.setAttribute('aSeam', new THREE.BufferAttribute(p.seam, 1));
}

// ---------- Camera ----------
let camTween = null;
// The turn the user gave the garment by dragging (see turnByHand).
const spinYaw = { yaw: 0, velocity: 0, from: null };

// Framing that shows the pattern piece being edited ("left"/"right" are the wearer's: the
// left sleeve is on +x).
const PANEL_VIEWS = {
  front: 'hero',
  back: 'back',
  sleeve_left: { dir: [1, 0.05, 0.25], dist: 1, lift: 0 },
  sleeve_right: { dir: [-1, 0.05, 0.25], dist: 1, lift: 0 },
  // The collar strip's middle is the back of the neck: look at it from behind and above.
  collar: { dir: [0.45, 0.4, -1], dist: 0.5, lift: 0.3 },
  // Its inside is seen over the front of the neck, looking down into the collar.
  collar_inner: { dir: [0.2, 1.1, 1], dist: 0.5, lift: 0.3 },
};

function presetPose(name) {
  const p = typeof name === 'string' ? PRESETS[name] : name;
  const target = new THREE.Vector3(0, modelHeight * (0.5 + p.lift), 0);
  const dir = new THREE.Vector3(...p.dir).normalize();
  // Distance that fits the whole garment in view, whichever of height or width is the limit.
  const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
  const fit = (1.25 * Math.max(modelHeight, modelWidth / camera.aspect)) / (2 * Math.tan(halfFov));
  const pos = target.clone().addScaledVector(dir, fit * p.dist);
  return { pos, target };
}

function goToPreset(name, instant) {
  const to = presetPose(name);
  if (instant) {
    camera.position.copy(to.pos);
    controls.target.copy(to.target);
    camTween = null;
    spinYaw.yaw = spinYaw.velocity = 0;
    spinYaw.from = null;
    return;
  }
  // The camera travels along an arc around the garment (never through it), easing in and out.
  const from = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
  const dest = new THREE.Spherical().setFromVector3(to.pos.clone().sub(to.target));
  let dTheta = dest.theta - from.theta;
  dTheta = Math.atan2(Math.sin(dTheta), Math.cos(dTheta));
  const span = Math.abs(dTheta) + Math.abs(dest.phi - from.phi);
  camTween = { from, dest, dTheta, fromTarget: controls.target.clone(), target: to.target, t: 0, dur: 0.9 + Math.min(0.7, span * 0.25) };
  // Presets frame the garment from the front: bring the turn the user gave it back home.
  spinYaw.from = spinYaw.yaw;
  spinYaw.velocity = 0;
}

const presetsEl = document.getElementById('presets');
const shootEl = document.getElementById('shootPresets');
const shootPick = new Set(['hero', 'back', 'threeq', 'detail']);
for (const [name, p] of Object.entries(PRESETS)) {
  const b = document.createElement('button');
  b.textContent = p.label;
  b.dataset.preset = name;
  b.classList.toggle('on', name === 'hero');
  b.onclick = () => {
    goToPreset(name);
    presetsEl.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  };
  presetsEl.appendChild(b);
  // Same preset in the floating bar over the 3D view.
  document.getElementById('viewPills').appendChild(b.cloneNode(true)).onclick = b.onclick;

  const s = document.createElement('button');
  s.textContent = p.label;
  s.classList.toggle('on', shootPick.has(name));
  s.onclick = () => {
    shootPick.has(name) ? shootPick.delete(name) : shootPick.add(name);
    s.classList.toggle('on', shootPick.has(name));
  };
  shootEl.appendChild(s);
}
document.getElementById('camLock').onchange = (e) => (controls.enabled = !e.target.checked);

// ---------- Layers / history ----------
// Snapshots of every piece's layers. A gesture (drag, wheel, nudge) changes the layers live
// and is recorded once when it settles; one-off actions record right away. A state equal to
// the current one is not stacked, and only the last HISTORY_MAX states are kept.
const HISTORY_MAX = 60;
const history = { stack: [], index: -1 };
let imageIds = 0;
let settleTimer = null;
const snapshot = () => Object.fromEntries(PARTS.map((p) => [p.key, parts[p.key].layers.map((l) => ({ ...l }))]));
const signature = (snap) => JSON.stringify(snap, (k, v) => (k === 'img' ? (v.__id ??= ++imageIds) : v));

function record() {
  clearTimeout(settleTimer);
  settleTimer = null;
  const snap = snapshot(), sig = signature(snap);
  if (history.stack[history.index]?.sig !== sig) {
    history.stack.length = history.index + 1;
    history.stack.push({ snap, sig });
    if (history.stack.length > HISTORY_MAX) history.stack.shift();
    history.index = history.stack.length - 1;
  }
  updateHistoryButtons();
}

// Gestures without a clear end (wheel, arrow keys) record after a short pause.
function settleLater(ms) {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    renderLayers();
    record();
  }, ms);
}
function settleNow() {
  if (!settleTimer) return;
  renderLayers();
  record();
}

function restore(index) {
  history.index = index;
  const { snap } = history.stack[index];
  for (const p of PARTS) {
    const part = parts[p.key];
    part.layers = snap[p.key].map((l) => ({ ...l }));
    if (!part.layers.some((l) => l.id === part.sel)) part.sel = null;
  }
  redrawAll();
  renderLayers();
  updateHistoryButtons();
}

function updateHistoryButtons() {
  document.getElementById('undo').disabled = history.index <= 0;
  document.getElementById('redo').disabled = history.index >= history.stack.length - 1;
}
function undo() {
  if (drag) return;
  settleNow();
  if (history.index > 0) restore(history.index - 1);
}
function redo() {
  if (drag) return;
  settleNow();
  if (history.index < history.stack.length - 1) restore(history.index + 1);
}
document.getElementById('undo').onclick = undo;
document.getElementById('redo').onclick = redo;

let nextId = 1;
const current = () => parts[state.panel];
const selected = () => current().layers.find((l) => l.id === current().sel) ?? null;

// Canvas point (pixels of the piece) -> layer position (fraction of the piece from its center, y up).
const toLayerPos = (part, p) => ({ x: p.x / part.canvas.width - 0.5, y: 0.5 - p.y / part.canvas.height });

// The first image on a piece covers it (a full pattern file); later ones are placed prints.
// The collar is a thin strip: an image that isn't strip-shaped would be cropped to a sliver
// as a cover, so it goes in whole as a print instead.
function defaultMode(part, img) {
  if (part.layers.length) return 'logo';
  const strip = img.width / img.height > (part.w / part.h) * 0.5;
  return isCollar(part.key) && !strip ? 'logo' : 'cover';
}
function addLayer(img, name, part = current(), at = null) {
  const mode = defaultMode(part, img);
  const y = 0;
  const layer = { id: nextId++, img, name, mode, scale: 1, x: 0, y, rot: 0, hidden: false };
  if (at) Object.assign(layer, toLayerPos(part, at));
  part.layers.push(layer);
  selectLayer(part.key, layer.id);
  redraw(part);
  record();
}

// The same artwork on another piece, at the same printed size.
function convertLayer(l, from, to) {
  const k = (layerFit(from, l) * PHYS[from.key]) / (layerFit(to, l) * PHYS[to.key]);
  return { ...l, scale: clampScale(l.scale * k) };
}

// ---------- Verification pattern ----------
// Fills every piece with the production grid (180 x 174.5 px cells in the 150 dpi pattern
// files) and numbered points, so each point can be found both on the 2D pattern and on
// the 3D garment.
const CHECK = {
  front: { prefix: 'F', color: '#ff2a2a' },
  back: { prefix: 'C', color: '#14b4ff' },
  sleeve_left: { prefix: 'ME', color: '#ffc61a' },
  sleeve_right: { prefix: 'MD', color: '#1ee650' },
  collar: { prefix: 'G', color: '#9a1aff' },
  collar_inner: { prefix: 'GI', color: '#ff7a1a' },
};

function makeCheckImage(part) {
  const { prefix, color } = CHECK[part.key], fileW = SIZES[part.key].fileW;
  const c = document.createElement('canvas');
  c.width = part.w;
  c.height = part.h;
  const x = c.getContext('2d');
  const k = part.w / fileW;
  x.fillStyle = color;
  x.fillRect(0, 0, c.width, c.height);
  x.strokeStyle = '#000';
  x.lineWidth = Math.max(2, 5 * k);
  x.beginPath();
  for (let gx = 166 * k; gx < c.width; gx += 180 * k) { x.moveTo(gx, 0); x.lineTo(gx, c.height); }
  for (let gy = 148 * k; gy < c.height; gy += 174.5 * k) { x.moveTo(0, gy); x.lineTo(c.width, gy); }
  x.stroke();

  // Points: a 5x5 lattice on body pieces; along the middle of the collar strip.
  const cols = [0.15, 0.325, 0.5, 0.675, 0.85];
  const pts = [];
  if (isCollar(part.key)) {
    for (const u of cols) pts.push([u, 0.5]);
  } else {
    for (const v of [0.1, 0.3, 0.5, 0.7, 0.9]) for (const u of cols) pts.push([u, v]);
  }
  const r = Math.min(c.width, c.height) * (isCollar(part.key) ? 0.3 : 0.035);
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.font = `bold ${Math.round(r * 0.9)}px sans-serif`;
  pts.forEach(([u, v], i) => {
    x.beginPath();
    x.arc(u * c.width, v * c.height, r, 0, Math.PI * 2);
    x.fillStyle = '#fff';
    x.fill();
    x.lineWidth = r * 0.15;
    x.stroke();
    x.fillStyle = '#000';
    x.fillText(`${prefix}${i + 1}`, u * c.width, v * c.height);
  });
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.src = c.toDataURL('image/png');
  });
}

document.getElementById('checkPattern').onclick = async () => {
  for (const p of PARTS) parts[p.key].layers = [];
  for (const p of PARTS) {
    const part = parts[p.key];
    part.layers.push({ id: nextId++, img: await makeCheckImage(part), name: `Verificação ${p.label}`, mode: 'cover', scale: 1, x: 0, y: 0, rot: 0, hidden: false });
    redraw(part);
  }
  renderLayers();
  record();
};

// Layers are named after the pattern piece (ESTAMPA_COSTAS, ESTAMPA_MANGA_E…), numbered
// when a piece gets more than one.
const LAYER_NAMES = { front: 'FRENTE', back: 'COSTAS', sleeve_left: 'MANGA_E', sleeve_right: 'MANGA_D', collar: 'GOLA', collar_inner: 'GOLA_INTERNA' };
function layerName(part) {
  const base = `ESTAMPA_${LAYER_NAMES[part.key]}`;
  const taken = new Set(part.layers.map((l) => l.name));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

// Images go on `part`; with `at` (canvas pixels) they are centered there, each next one
// slightly offset so a batch does not stack exactly.
function loadImages(files, part = current(), at = null) {
  [...files].filter((f) => f?.type.startsWith('image/')).forEach((file, i) => {
    const img = new Image();
    img.onload = () => addLayer(img, layerName(part), part, at && { x: at.x + i * 0.02 * part.w, y: at.y + i * 0.02 * part.h });
    img.src = URL.createObjectURL(file);
  });
}

const layerInput = document.getElementById('layerInput');
let importTarget = null; // { key, at } when importing from the piece menu
document.getElementById('addLayer').onclick = () => {
  importTarget = null;
  layerInput.click();
};
layerInput.onchange = () => {
  const t = importTarget;
  loadImages(layerInput.files, t ? parts[t.key] : current(), t?.at ?? null);
  importTarget = null;
  layerInput.value = '';
};

const panelPick = document.getElementById('panelPick');
for (const p of PARTS) {
  const b = document.createElement('button');
  b.textContent = p.label;
  b.dataset.panel = p.key;
  b.onclick = () => selectPart(p.key);
  panelPick.appendChild(b);
}

// The camera turns to the piece being edited (toggle in the board bar).
let followPanel = true;
function selectPart(key) {
  if (state.panel === key) return;
  state.panel = key;
  if (followPanel && !state.recording) goToPreset(PANEL_VIEWS[key]);
  renderLayers();
}
function selectLayer(key, id) {
  selectPart(key);
  parts[key].sel = id;
  renderLayers();
}
function deselect() {
  current().sel = null;
  renderLayers();
}

const layersEl = document.getElementById('layers');
const propsEl = document.getElementById('layerProps');

function renderLayers() {
  document.getElementById('layerPanelName').textContent = `· ${current().label}`;
  panelPick.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.panel === state.panel));
  const part = current();
  layersEl.innerHTML = '';
  [...part.layers].reverse().forEach((l) => {
    const li = document.createElement('li');
    li.className = (l.id === part.sel ? 'sel ' : '') + (l.hidden ? 'hidden' : '');
    li.innerHTML = `<img /><span class="name"></span>
      <button data-a="up" title="Subir"><svg><use href="#i-up"/></svg></button><button data-a="down" title="Descer"><svg><use href="#i-down"/></svg></button>
      <button data-a="hide" title="${l.hidden ? 'Mostrar' : 'Ocultar'}"><svg><use href="#i-${l.hidden ? 'eyeOff' : 'eye'}"/></svg></button>
      <button data-a="del" title="Excluir"><svg><use href="#i-x"/></svg></button>`;
    li.querySelector('img').src = l.img.src;
    li.querySelector('.name').textContent = l.name;
    li.onclick = (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      const i = part.layers.indexOf(l);
      if (a === 'up' && i < part.layers.length - 1) part.layers.splice(i, 2, part.layers[i + 1], l);
      if (a === 'down' && i > 0) part.layers.splice(i - 1, 2, l, part.layers[i - 1]);
      if (a === 'hide') l.hidden = !l.hidden;
      if (a === 'del') {
        part.layers.splice(i, 1);
        if (part.sel === l.id) part.sel = null;
      } else {
        part.sel = l.id;
      }
      redraw(part);
      renderLayers();
      if (a) record();
    };
    layersEl.appendChild(li);
  });
  const l = selected();
  propsEl.classList.toggle('off', !l);
  if (l) propsEl.querySelectorAll('[data-k]').forEach((ctl) => (ctl.value = l[ctl.dataset.k]));
  drawEditor();
}

propsEl.querySelectorAll('[data-k]').forEach((ctl) => {
  ctl.oninput = () => {
    const l = selected();
    if (!l) return;
    l[ctl.dataset.k] = ctl.type === 'range' ? parseFloat(ctl.value) : ctl.value;
    redraw(current());
  };
  ctl.onchange = () => selected() && record();
});

propsEl.querySelectorAll('[data-act]').forEach((b) => {
  b.onclick = () => {
    const act = { dup: 'duplicate', next: 'next' }[b.dataset.act] ?? b.dataset.act;
    if (act === 'next') {
      const i = PARTS.findIndex((p) => p.key === state.panel);
      return copyTo([PARTS[(i + 1) % PARTS.length].key]);
    }
    layerAction(act);
  };
});

// ---------- Layer actions (floating bar, side panel, shortcuts) ----------
const ROT_SNAP = 3; // degrees: rotation sticks to 0/90/180/270 when this close

function snapAngle(deg, step15) {
  const step = step15 ? 15 : 90;
  const r = Math.round(deg / step) * step;
  const out = step15 || Math.abs(deg - r) <= ROT_SNAP ? r : deg;
  return ((out + 540) % 360) - 180;
}

function layerAction(act) {
  const l = selected();
  if (!l) return;
  const part = current(), i = part.layers.indexOf(l);
  switch (act) {
    case 'center': Object.assign(l, { x: 0, y: 0 }); break;
    case 'fill': Object.assign(l, { mode: 'cover', scale: 1, x: 0, y: 0, rot: 0, sx: undefined, sy: undefined }); break;
    case 'unstretch': Object.assign(l, { sx: undefined, sy: undefined }); break;
    case 'rotL': l.rot = snapAngle(l.rot - 90, false); break;
    case 'rotR': l.rot = snapAngle(l.rot + 90, false); break;
    case 'forward': if (i < part.layers.length - 1) part.layers.splice(i, 2, part.layers[i + 1], l); break;
    case 'backward': if (i > 0) part.layers.splice(i - 1, 2, l, part.layers[i - 1]); break;
    case 'duplicate': {
      const copy = { ...l, id: nextId++, name: `${l.name} (cópia)`, x: l.x + 0.02, y: l.y - 0.02, hidden: false };
      part.layers.push(copy);
      part.sel = copy.id;
      break;
    }
    case 'remove':
      part.layers.splice(i, 1);
      part.sel = null;
      break;
    default: return;
  }
  redraw(part);
  renderLayers();
  record();
}

// Copies the selected art onto other pieces at the same printed size and relative position.
function copyTo(keys) {
  const l = selected();
  if (!l) return;
  const from = current();
  const targets = keys.filter((k) => k !== from.key);
  for (const key of targets) {
    const to = parts[key];
    to.layers.push({ ...convertLayer(l, from, to), id: nextId++, hidden: false });
    redraw(to);
  }
  if (!targets.length) return;
  record();
  toast(targets.length === 1 ? `Copiado para ${parts[targets[0]].label}.` : 'Copiado para todos os painéis.');
}

// Moves a layer to another piece, keeping its printed size, centered on a board point.
function moveLayerTo(l, from, to, boardPt) {
  const R = board.rects[to.key];
  const moved = { ...convertLayer(l, from, to), ...toLayerPos(to, { x: (boardPt.x - R.x) / R.k, y: (boardPt.y - R.y) / R.k }) };
  from.layers.splice(from.layers.indexOf(l), 1);
  from.sel = null;
  to.layers.push(moved);
  redraw(from);
  redraw(to);
  selectLayer(to.key, moved.id);
}

function clearAll() {
  if (!PARTS.some((p) => parts[p.key].layers.length)) return;
  for (const p of PARTS) {
    parts[p.key].layers = [];
    parts[p.key].sel = null;
    redraw(parts[p.key]);
  }
  renderLayers();
  record();
  toast('Folha limpa. Ctrl+Z desfaz.');
}

// Copy / paste of a layer goes through the system clipboard with a tag, so Ctrl+C on the
// board and Ctrl+V on another piece works like in a design tool; pasted images still land
// on the open piece.
const CLIP_TAG = 'mockup3d-arte:';
let clip = null; // { layer, from, pastes }

function pasteLayer() {
  if (!clip) return;
  const to = current();
  clip.pastes += 1;
  const same = to === clip.from;
  const base = same ? clip.layer : convertLayer(clip.layer, clip.from, to);
  const off = same ? 0.03 * clip.pastes : 0;
  const copy = { ...base, id: nextId++, name: `${clip.layer.name} (cópia)`, x: base.x + off, y: base.y - off, hidden: false };
  to.layers.push(copy);
  to.sel = copy.id;
  redraw(to);
  renderLayers();
  record();
}

const isTyping = (t) => !!t && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable);
window.addEventListener('copy', (e) => {
  if (isTyping(e.target) || window.getSelection()?.toString()) return;
  const l = selected();
  if (!l) return;
  clip = { layer: { ...l }, from: current(), pastes: 0 };
  e.preventDefault();
  e.clipboardData.setData('text/plain', CLIP_TAG + l.id);
  toast('Arte copiada. Ctrl+V cola no painel aberto.');
});
window.addEventListener('paste', (e) => {
  if (isTyping(e.target)) return;
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.some((f) => f.type.startsWith('image/'))) {
    e.preventDefault();
    return loadImages(files);
  }
  if ((e.clipboardData?.getData('text/plain') ?? '').startsWith(CLIP_TAG)) {
    e.preventDefault();
    pasteLayer();
  }
});

// ---------- 2D editor ----------
const editor = document.getElementById('editor2d');
const ectx = editor.getContext('2d');
const boardWrap = editor.parentElement;
const dprOf = () => editor.width / Math.max(1, editor.clientWidth);

// Pattern board: every piece laid out on one sheet (collar on top, front and back, then the
// sleeves) at true relative size, in board units. k = board units per canvas pixel.
const BOARD_GAP = 170, BOARD_LABEL = 130;
const board = (() => {
  // Same arrangement as the modeler's UV template: Manga D under the front, Manga E under the back.
  const rows = [['collar', 'collar_inner'], ['front', 'back'], ['sleeve_right', 'sleeve_left']];
  const k = Object.fromEntries(PARTS.map((p) => [p.key, PHYS[p.key] / PHYS.front]));
  const rowW = (row) => row.reduce((s, key) => s + parts[key].w * k[key], 0) + BOARD_GAP * (row.length - 1);
  const W = Math.max(...rows.map(rowW));
  const rects = {};
  let y = BOARD_LABEL;
  for (const row of rows) {
    let x = (W - rowW(row)) / 2, rh = 0;
    for (const key of row) {
      const w = parts[key].w * k[key], h = parts[key].h * k[key];
      rects[key] = { x, y, w, h, k: k[key] };
      x += w + BOARD_GAP;
      rh = Math.max(rh, h);
    }
    y += rh + BOARD_GAP + BOARD_LABEL;
  }
  return { W, H: y - BOARD_LABEL, rects };
})();
const view = { zoom: 1, px: 0, py: 0 };
const ZOOM = { min: 0.3, max: 8, step: 1.25 };

// Board units -> editor canvas pixels (device pixels). The sheet fits the area left free
// by the piece tabs on top and the edit drawer on the right (when open).
const editDrawer = document.getElementById('editDrawer');
const TOP_INSET = 52; // CSS px under the piece tabs
const LEFT_INSET = 52; // CSS px right of the tool column
function boardInsets() {
  const dpr = dprOf();
  const right = editDrawer.hidden ? 0 : editDrawer.offsetWidth + 20;
  // The tool column on the left covers ~52 CSS px: keep the sheet (collar labels) clear of it.
  return { top: TOP_INSET * dpr, right: right * dpr, left: LEFT_INSET * dpr };
}
function editorFit() {
  const ins = boardInsets();
  const aw = Math.max(1, editor.width - ins.right - ins.left), ah = Math.max(1, editor.height - ins.top);
  const fit = Math.min(aw / board.W, ah / board.H) * 0.92;
  const s = fit * view.zoom;
  return { s, ox: ins.left + (aw - board.W * s) / 2 + view.px, oy: ins.top + (ah - board.H * s) / 2 + view.py };
}
// Screen transform of a piece: canvas pixel (x, y) -> (ox + x * k, oy + y * k).
function pieceScreen(key) {
  const { s, ox, oy } = editorFit(), R = board.rects[key];
  return { k: s * R.k, ox: ox + R.x * s, oy: oy + R.y * s };
}
const toScreen = (e) => {
  const r = editor.getBoundingClientRect(), dpr = dprOf();
  return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr };
};
const toBoard = (pt) => {
  const { s, ox, oy } = editorFit();
  return { x: (pt.x - ox) / s, y: (pt.y - oy) / s };
};
const toPiece = (key, pt) => {
  const P = pieceScreen(key);
  return { x: (pt.x - P.ox) / P.k, y: (pt.y - P.oy) / P.k };
};
// Piece whose rectangle holds a board point (labels and a thin margin count for flat pieces).
function pieceAtBoard(b) {
  return PARTS.map((p) => p.key).find((key) => {
    const R = board.rects[key];
    return b.x >= R.x && b.x <= R.x + R.w && b.y >= R.y && b.y <= R.y + R.h;
  }) ?? null;
}
function nearestPiece(b) {
  let best = null, bestD = Infinity;
  for (const p of PARTS) {
    const R = board.rects[p.key];
    const d = Math.hypot(Math.max(R.x - b.x, 0, b.x - R.x - R.w), Math.max(R.y - b.y, 0, b.y - R.y - R.h));
    if (d < bestD) [best, bestD] = [p.key, d];
  }
  return best;
}

// ---------- Mold shapes ----------
// Each piece's outline is a vector path in canvas pixels, traced once from its cutting knife
// (red on black, rasterized from the garment's UV island by scripts/build-garment.mjs). It clips the piece on the board, draws its outline at
// any zoom and highlights drop targets. Pieces without a knife are rectangles.
const KNIFE_OF = { front: 'front', back: 'back', sleeve_left: 'sleeve_left', sleeve_right: 'sleeve_right', collar: 'collar', collar_inner: 'collar' };
const molds = {};
for (const p of PARTS) {
  molds[p.key] = new Path2D();
  molds[p.key].rect(0, 0, p.w, p.h);
}

// Inside of the cut = every pixel not reachable from the image corners without crossing the
// red line (the line itself counts as inside).
function knifeInside(img) {
  const w = img.width, h = img.height;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, w, h).data;
  const red = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) red[i] = d[i * 4] > 110 && d[i * 4] > d[i * 4 + 1] * 1.8 ? 1 : 0;
  const outside = new Uint8Array(w * h);
  const stack = [0, w - 1, (h - 1) * w, h * w - 1].filter((i) => !red[i]);
  stack.forEach((i) => (outside[i] = 1));
  while (stack.length) {
    const i = stack.pop(), px = i % w, py = (i / w) | 0;
    for (const j of [px > 0 ? i - 1 : -1, px < w - 1 ? i + 1 : -1, py > 0 ? i - w : -1, py < h - 1 ? i + w : -1]) {
      if (j >= 0 && !outside[j] && !red[j]) {
        outside[j] = 1;
        stack.push(j);
      }
    }
  }
  const inside = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) inside[i] = 1 - outside[i];
  return { inside, w, h };
}

// Outer boundary of a binary mask as a closed polygon on pixel corners: every inside pixel
// edge that faces outside becomes a directed segment (inside on the right), and segments
// are chained into loops; the longest loop is the piece.
function traceOutline({ inside, w, h }) {
  const isIn = (x, y) => x >= 0 && y >= 0 && x < w && y < h && inside[y * w + x] === 1;
  const W1 = w + 1, next = new Map();
  const add = (x0, y0, x1, y1) => {
    const k = y0 * W1 + x0;
    if (!next.has(k)) next.set(k, []);
    next.get(k).push(y1 * W1 + x1);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!isIn(x, y)) continue;
      if (!isIn(x, y - 1)) add(x, y, x + 1, y);
      if (!isIn(x + 1, y)) add(x + 1, y, x + 1, y + 1);
      if (!isIn(x, y + 1)) add(x + 1, y + 1, x, y + 1);
      if (!isIn(x - 1, y)) add(x, y + 1, x, y);
    }
  }
  let best = [];
  for (const [start, outs] of next) {
    while (outs.length) {
      const loop = [];
      let v = start;
      do {
        const list = next.get(v);
        if (!list?.length) break;
        loop.push(v);
        v = list.pop();
      } while (v !== start);
      if (loop.length > best.length) best = loop;
    }
  }
  return best.map((v) => ({ x: v % W1, y: Math.floor(v / W1) }));
}

// Douglas-Peucker on an open polyline.
function simplifyLine(pts, eps) {
  const segDist = (p, a, b) => {
    const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
  };
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let idx = -1, dmax = eps;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(pts[i], pts[a], pts[b]);
      if (d > dmax) [idx, dmax] = [i, d];
    }
    if (idx >= 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}
function simplifyLoop(pts, eps) {
  if (pts.length < 4) return pts;
  let far = 0, fd = -1;
  pts.forEach((p, i) => {
    const d = Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
    if (d > fd) [far, fd] = [i, d];
  });
  const a = simplifyLine(pts.slice(0, far + 1), eps);
  const b = simplifyLine([...pts.slice(far), pts[0]], eps);
  return [...a, ...b.slice(1, -1)];
}

// Closed path through the polygon: sharp turns (>= 55°) stay corners, gentle ones become
// quadratic curves through the edge midpoints, so the staircase of the trace reads as the
// smooth cut line.
function smoothPath(pts, sx, sy) {
  const n = pts.length, at = (i) => pts[(i + n) % n];
  const turn = (a, b, c) => {
    const t1 = Math.atan2(b.y - a.y, b.x - a.x), t2 = Math.atan2(c.y - b.y, c.x - b.x);
    return Math.abs(((t2 - t1 + 3 * Math.PI) % (2 * Math.PI)) - Math.PI) * (180 / Math.PI);
  };
  const corner = pts.map((p, i) => turn(at(i - 1), p, at(i + 1)) >= 55);
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const path = new Path2D();
  const P = (p) => [p.x * sx, p.y * sy];
  const first = corner[0] ? at(0) : mid(at(-1), at(0));
  path.moveTo(...P(first));
  for (let i = 1; i <= n; i++) {
    const p = at(i);
    if (corner[i % n]) {
      path.lineTo(...P(p));
      continue;
    }
    const end = corner[(i + 1) % n] ? at(i + 1) : mid(p, at(i + 1));
    path.quadraticCurveTo(...P(p), ...P(end));
  }
  path.closePath();
  return path;
}

for (const name of new Set(Object.values(KNIFE_OF))) {
  const img = new Image();
  img.onload = () => {
    const mask = knifeInside(img);
    const loop = simplifyLoop(traceOutline(mask), 1.2);
    if (loop.length < 3) return;
    for (const p of PARTS) {
      if (KNIFE_OF[p.key] !== name) continue;
      // The inside of the collar is seen from the other side: its outline is the mirror.
      const pts = p.key === 'collar_inner' ? loop.map((q) => ({ x: mask.w - q.x, y: q.y })).reverse() : loop;
      molds[p.key] = smoothPath(pts, p.w / mask.w, p.h / mask.h);
    }
    drawEditor();
  };
  img.src = `knives/${name}.png`;
}

// ---------- Board drawing ----------
const UI = {
  accent: '#ffffff', guide: '#ff4fd8', drop: '#fa8072', knife: '#ff3b3b',
  ghost: 0.28, rotStem: 28, handle: 10, snap: 7,
  touch: { mouse: 10, touch: 18 }, // grab tolerance in CSS pixels
};

// Redraws are batched to one per frame.
let boardQueued = false;
const selOverlay = document.createElement('canvas');
function drawEditor() {
  if (boardQueued) return;
  boardQueued = true;
  requestAnimationFrame(paintBoard);
}

// Selected / hovered layer box in editor pixels: center, half sizes, rotation.
function layerBox(key, l) {
  const P = pieceScreen(key), f = layerFrame(parts[key], l);
  return { cx: P.ox + f.cx * P.k, cy: P.oy + f.cy * P.k, hw: (f.w * P.k) / 2, hh: (f.h * P.k) / 2, rot: f.rot };
}

function pill(x, y, w, h) {
  ectx.beginPath();
  ectx.roundRect(x - w / 2, y - h / 2, w, h, Math.min(w, h) / 2);
  ectx.fill();
  ectx.stroke();
}

function paintBoard() {
  boardQueued = false;
  flushBakes();
  const dpr = dprOf(), { s, ox, oy } = editorFit();
  ectx.setTransform(1, 0, 0, 1, 0, 0);
  ectx.clearRect(0, 0, editor.width, editor.height);
  ectx.imageSmoothingQuality = 'high';
  const at = (key) => {
    const P = pieceScreen(key);
    ectx.setTransform(P.k, 0, 0, P.k, P.ox, P.oy);
    return P.k;
  };

  // 1. Ghost: every layer at low opacity, including what falls outside its piece, so art
  //    can be placed by what will be cut away too.
  ectx.save();
  ectx.globalAlpha = UI.ghost;
  for (const p of PARTS) {
    at(p.key);
    for (const l of parts[p.key].layers) if (!l.hidden) drawLayer(ectx, parts[p.key], l);
  }
  ectx.restore();

  // 2. Pieces: shadowed shape, the baked canvas clipped to the cut, and the outline.
  for (const p of PARTS) {
    const part = parts[p.key], mold = molds[p.key], k = at(p.key);
    const active = p.key === state.panel, drop = p.key === drag?.dropTarget;
    ectx.save();
    ectx.shadowColor = 'rgba(0,0,0,.45)';
    ectx.shadowBlur = 22 * dpr;
    ectx.shadowOffsetY = 6 * dpr;
    ectx.fillStyle = partColor(part);
    ectx.fill(mold);
    ectx.restore();
    ectx.save();
    ectx.clip(mold);
    ectx.drawImage(part.canvas, 0, 0);
    if (drop) {
      ectx.fillStyle = 'rgba(250,128,114,.16)';
      ectx.fill(mold);
    }
    ectx.restore();
    ectx.lineWidth = ((active || drop ? 1.6 : 1) * dpr) / k;
    ectx.strokeStyle = drop ? UI.drop : KNIFE_OF[p.key] ? UI.knife : active ? 'rgba(255,255,255,.9)' : 'rgba(255,255,255,.3)';
    ectx.stroke(mold);
  }

  // 3. The selected art over the other pieces: drawn on an overlay with its own piece cut
  //    out, so the part that leaves its piece (or is being dragged onto another) stays visible.
  const selL = selected();
  if (selL && !selL.hidden) {
    if (selOverlay.width !== editor.width || selOverlay.height !== editor.height) {
      selOverlay.width = editor.width;
      selOverlay.height = editor.height;
    }
    const o = selOverlay.getContext('2d'), P = pieceScreen(state.panel);
    o.setTransform(1, 0, 0, 1, 0, 0);
    o.clearRect(0, 0, selOverlay.width, selOverlay.height);
    o.setTransform(P.k, 0, 0, P.k, P.ox, P.oy);
    o.globalAlpha = drag?.mode === 'move' ? 0.6 : 0.3;
    drawLayer(o, current(), selL);
    o.globalAlpha = 1;
    o.globalCompositeOperation = 'destination-out';
    o.fill(molds[state.panel]);
    o.globalCompositeOperation = 'source-over';
    ectx.setTransform(1, 0, 0, 1, 0, 0);
    ectx.drawImage(selOverlay, 0, 0);
  }

  // 4. Labels.
  ectx.setTransform(1, 0, 0, 1, 0, 0);
  ectx.textBaseline = 'bottom';
  // Labels shrink (down to 9px) to fit over their piece; the art count shows only if it fits.
  for (const p of PARTS) {
    const R = board.rects[p.key], active = p.key === state.panel;
    const x = ox + R.x * s, y = oy + R.y * s, room = R.w * s;
    const font = (px) => `${active ? 600 : 500} ${px}px Geist, sans-serif`;
    let size = 12 * dpr;
    ectx.font = font(size);
    const w12 = ectx.measureText(p.label).width;
    if (w12 > room) size = Math.max(9 * dpr, (size * room) / w12);
    ectx.font = font(Math.round(size));
    ectx.fillStyle = active ? '#fff' : 'rgba(235,235,240,.55)';
    ectx.fillText(p.label, x, y - 7 * dpr);
    const n = parts[p.key].layers.length;
    if (n) {
      const w = ectx.measureText(p.label).width, count = `· ${n} ${n === 1 ? 'arte' : 'artes'}`;
      ectx.font = `500 ${Math.round(Math.min(10.5 * dpr, size * 0.88))}px Geist, sans-serif`;
      if (w + 6 * dpr + ectx.measureText(count).width <= room) {
        ectx.fillStyle = 'rgba(235,235,240,.4)';
        ectx.fillText(count, x + w + 6 * dpr, y - 7 * dpr);
      }
    }
  }

  // 4. Center guides while a dragged layer is snapped to the middle of its piece.
  if (drag?.guides && (drag.guides.x || drag.guides.y)) {
    const P = pieceScreen(drag.key), part = parts[drag.key];
    ectx.save();
    ectx.strokeStyle = UI.guide;
    ectx.lineWidth = dpr;
    ectx.setLineDash([4 * dpr, 4 * dpr]);
    ectx.beginPath();
    if (drag.guides.x) {
      ectx.moveTo(P.ox + (part.w / 2) * P.k, P.oy);
      ectx.lineTo(P.ox + (part.w / 2) * P.k, P.oy + part.h * P.k);
    }
    if (drag.guides.y) {
      ectx.moveTo(P.ox, P.oy + (part.h / 2) * P.k);
      ectx.lineTo(P.ox + part.w * P.k, P.oy + (part.h / 2) * P.k);
    }
    ectx.stroke();
    ectx.restore();
  }

  // 5. Hover outline on another layer.
  const sel = selected();
  if (hover && !drag && !(hover.key === state.panel && hover.id === sel?.id)) {
    const l = parts[hover.key].layers.find((x) => x.id === hover.id);
    if (l) {
      const b = layerBox(hover.key, l);
      ectx.save();
      ectx.translate(b.cx, b.cy);
      ectx.rotate(b.rot);
      ectx.strokeStyle = 'rgba(139,132,255,.75)';
      ectx.lineWidth = dpr;
      ectx.strokeRect(-b.hw, -b.hh, b.hw * 2, b.hh * 2);
      ectx.restore();
    }
  }

  // 6. Selection: frame, corner and side handles, rotation knob; angle while rotating.
  if (sel && !sel.hidden) {
    const b = layerBox(state.panel, sel);
    const moving = drag?.mode === 'move';
    ectx.save();
    ectx.translate(b.cx, b.cy);
    ectx.rotate(b.rot);
    ectx.strokeStyle = UI.accent;
    ectx.lineWidth = 1.5 * dpr;
    ectx.strokeRect(-b.hw, -b.hh, b.hw * 2, b.hh * 2);
    if (!moving) {
      const ky = -b.hh - UI.rotStem * dpr;
      ectx.beginPath();
      ectx.moveTo(0, -b.hh);
      ectx.lineTo(0, ky);
      ectx.stroke();
      ectx.fillStyle = '#fff';
      ectx.beginPath();
      ectx.arc(0, ky, 7 * dpr, 0, Math.PI * 2);
      ectx.fill();
      ectx.stroke();
      ectx.beginPath();
      ectx.lineWidth = 1.3 * dpr;
      ectx.arc(0, ky, 3.2 * dpr, -Math.PI * 0.9, Math.PI * 0.4);
      ectx.stroke();
      ectx.lineWidth = 1.5 * dpr;
      const hs = UI.handle * dpr;
      for (const [hx, hy] of [[-b.hw, -b.hh], [b.hw, -b.hh], [b.hw, b.hh], [-b.hw, b.hh]]) pill(hx, hy, hs, hs);
      if (b.hw > 26 * dpr) {
        pill(0, -b.hh, 18 * dpr, 7 * dpr);
        pill(0, b.hh, 18 * dpr, 7 * dpr);
      }
      if (b.hh > 26 * dpr) {
        pill(-b.hw, 0, 7 * dpr, 18 * dpr);
        pill(b.hw, 0, 7 * dpr, 18 * dpr);
      }
    }
    ectx.restore();
    if (drag?.mode === 'rotate') {
      const txt = `${Math.round(sel.rot)}°`;
      ectx.font = `600 ${Math.round(11 * dpr)}px Geist, sans-serif`;
      const w = ectx.measureText(txt).width + 14 * dpr, h = 20 * dpr;
      const x = b.cx - w / 2, y = b.cy - Math.hypot(b.hw, b.hh) - UI.rotStem * dpr - 30 * dpr;
      ectx.fillStyle = 'rgba(10,10,12,.85)';
      ectx.beginPath();
      ectx.roundRect(x, y, w, h, h / 2);
      ectx.fill();
      ectx.fillStyle = '#fff';
      ectx.textBaseline = 'middle';
      ectx.fillText(txt, x + 7 * dpr, y + h / 2 + 0.5);
    }
  }
  document.getElementById('zoomPct').textContent = `${Math.round(view.zoom * 100)}%`;
  placeSelBar();
}

function resizeEditor() {
  const dpr = Math.min(window.devicePixelRatio, 2);
  editor.width = Math.max(1, Math.round(editor.clientWidth * dpr));
  editor.height = Math.max(1, Math.round(editor.clientHeight * dpr));
  drawEditor();
}

// Keeps the board point under (cx, cy) fixed while zooming.
function setZoom(z, cx = editor.width / 2, cy = editor.height / 2) {
  const before = editorFit();
  const bx = (cx - before.ox) / before.s, by = (cy - before.oy) / before.s;
  view.zoom = Math.min(ZOOM.max, Math.max(ZOOM.min, z));
  const after = editorFit();
  view.px += cx - (after.ox + bx * after.s);
  view.py += cy - (after.oy + by * after.s);
  drawEditor();
}
function zoomFit() {
  Object.assign(view, { zoom: 1, px: 0, py: 0 });
  drawEditor();
}
document.getElementById('zoomIn').onclick = () => setZoom(view.zoom * ZOOM.step);
document.getElementById('zoomOut').onclick = () => setZoom(view.zoom / ZOOM.step);
document.getElementById('zoomFit').onclick = zoomFit;

// ---------- Hit testing ----------
// Part of a layer box under a screen point: rotation knob, a corner or side handle (ux/uy =
// which edges move), or the inside.
function gripAt(b, pt, tol) {
  const c = Math.cos(-b.rot), sn = Math.sin(-b.rot);
  const dx = pt.x - b.cx, dy = pt.y - b.cy;
  const lx = dx * c - dy * sn, ly = dx * sn + dy * c;
  const dpr = dprOf();
  if (tol > 0 && Math.hypot(lx, ly + b.hh + UI.rotStem * dpr) <= tol) return { kind: 'rotate' };
  const nearX = Math.abs(Math.abs(lx) - b.hw) <= tol, nearY = Math.abs(Math.abs(ly) - b.hh) <= tol;
  const sgn = (v) => (v < 0 ? -1 : 1);
  if (tol > 0 && nearX && nearY) return { kind: 'resize', ux: sgn(lx), uy: sgn(ly) };
  if (tol > 0 && nearX && Math.abs(ly) <= Math.max(tol, b.hh * 0.35)) return { kind: 'resize', ux: sgn(lx), uy: 0 };
  if (tol > 0 && nearY && Math.abs(lx) <= Math.max(tol, b.hw * 0.35)) return { kind: 'resize', ux: 0, uy: sgn(ly) };
  if (Math.abs(lx) <= b.hw && Math.abs(ly) <= b.hh) return { kind: 'inside' };
  return null;
}

// What is under a screen point: the selected layer's handles first, then the top layer of
// the piece under the pointer, then layers of other pieces whose art reaches the point.
function hitAt(pt, tol) {
  const sel = selected();
  if (sel && !sel.hidden) {
    const g = gripAt(layerBox(state.panel, sel), pt, tol);
    if (g) return { key: state.panel, layer: sel, grip: g };
  }
  const under = pieceAtBoard(toBoard(pt));
  const order = under ? [under, ...PARTS.map((p) => p.key).filter((k) => k !== under)] : PARTS.map((p) => p.key);
  for (const key of order) {
    const l = [...parts[key].layers].reverse().find((x) => !x.hidden && gripAt(layerBox(key, x), pt, 0)?.kind === 'inside');
    if (l && (key === under || !under)) return { key, layer: l, grip: { kind: 'inside' } };
  }
  return null;
}

// Resize cursor follows the handle direction and the layer's rotation.
const RESIZE_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];
function cursorFor(hit) {
  if (!hit) return null;
  if (hit.grip.kind === 'inside') return 'move';
  if (hit.grip.kind === 'rotate') return 'grab';
  const a = Math.atan2(hit.grip.uy, hit.grip.ux) + (hit.layer.rot * Math.PI) / 180;
  return RESIZE_CURSORS[((Math.round(a / (Math.PI / 4)) % 4) + 4) % 4];
}

// ---------- Pointer ----------
const pointers = new Map();
let drag = null;
let hover = null; // { key, id } of the layer under the pointer
let spaceDown = false, overBoard = false;
let ratioLocked = true;
const tolOf = (e) => (e.pointerType === 'touch' ? UI.touch.touch : UI.touch.mouse) * dprOf();

function updateHover(pt, e) {
  const hit = hitAt(pt, tolOf(e));
  const cur = spaceDown ? 'grab' : cursorFor(hit) ?? (pieceAtBoard(toBoard(pt)) ? 'pointer' : 'default');
  if (editor.style.cursor !== cur) editor.style.cursor = cur;
  const h = hit && hit.grip.kind === 'inside' ? { key: hit.key, id: hit.layer.id } : null;
  if (h?.id !== hover?.id || h?.key !== hover?.key) {
    hover = h;
    drawEditor();
  }
}

function startPinch() {
  if (drag && drag.mode !== 'pan' && drag.moved) {
    renderLayers();
    record();
  }
  const [a, b] = [...pointers.values()];
  drag = { mode: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, view: { ...view } };
}

editor.addEventListener('pointerdown', (e) => {
  hideMenus();
  editor.setPointerCapture(e.pointerId);
  const pt = toScreen(e);
  pointers.set(e.pointerId, pt);
  if (pointers.size === 2) return startPinch();
  if (pointers.size > 2) return;
  // Middle button or Space + drag always pans.
  if (e.button === 1 || spaceDown) {
    e.preventDefault();
    drag = { mode: 'pan', last: pt };
    return;
  }
  const hit = hitAt(pt, tolOf(e));
  if (!hit) {
    drag = { mode: 'pan', last: pt, tap: { pt, key: pieceAtBoard(toBoard(pt)) } };
    return;
  }
  const { key, layer: l, grip } = hit;
  selectLayer(key, l.id);
  const part = parts[key], f = layerFrame(part, l), p = toPiece(key, pt);
  if (grip.kind === 'resize') {
    drag = { mode: 'resize', key, l, grip, start: { f, scale: l.scale, sx: l.sx ?? 1, sy: l.sy ?? 1 } };
  } else if (grip.kind === 'rotate') {
    drag = { mode: 'rotate', key, l, startRot: l.rot, startAngle: Math.atan2(p.y - f.cy, p.x - f.cx), center: { x: f.cx, y: f.cy } };
    editor.style.cursor = 'grabbing';
  } else {
    drag = { mode: 'move', key, l, origin: p, center: { x: f.cx, y: f.cy } };
  }
});

editor.addEventListener('pointermove', (e) => {
  const pt = toScreen(e);
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, pt);
  if (!drag) return updateHover(pt, e);
  const dpr = dprOf();
  if (drag.tap && Math.hypot(pt.x - drag.tap.pt.x, pt.y - drag.tap.pt.y) > 4 * dpr) drag.tap = null;

  if (drag.mode === 'pinch') {
    const [a, b] = [...pointers.values()];
    if (!a || !b) return;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    Object.assign(view, drag.view);
    setZoom((drag.view.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / drag.dist, drag.mid.x, drag.mid.y);
    view.px += mid.x - drag.mid.x;
    view.py += mid.y - drag.mid.y;
    return;
  }
  if (drag.mode === 'pan') {
    view.px += pt.x - drag.last.x;
    view.py += pt.y - drag.last.y;
    drag.last = pt;
    if (!drag.tap) editor.style.cursor = 'grabbing';
    drawEditor();
    return;
  }

  const part = parts[drag.key], l = drag.l, P = pieceScreen(drag.key), p = toPiece(drag.key, pt);
  drag.moved = true;
  if (drag.mode === 'move') {
    let cx = drag.center.x + p.x - drag.origin.x, cy = drag.center.y + p.y - drag.origin.y;
    // Snap to the piece's center lines within a few screen pixels (Alt moves freely).
    const snap = (UI.snap * dpr) / P.k;
    const gx = !e.altKey && Math.abs(cx - part.w / 2) <= snap, gy = !e.altKey && Math.abs(cy - part.h / 2) <= snap;
    if (gx) cx = part.w / 2;
    if (gy) cy = part.h / 2;
    drag.guides = { x: gx, y: gy };
    Object.assign(l, toLayerPos(part, { x: cx, y: cy }));
    // Dragging the center over another piece moves the art there on release.
    const R = board.rects[drag.key];
    const target = pieceAtBoard({ x: R.x + cx * R.k, y: R.y + cy * R.k });
    drag.dropTarget = target && target !== drag.key ? target : null;
    drag.dropAt = { x: R.x + cx * R.k, y: R.y + cy * R.k };
  } else if (drag.mode === 'resize') {
    resizeLayer(part, l, drag, p, e, P.k);
  } else {
    const a = Math.atan2(p.y - drag.center.y, p.x - drag.center.x);
    l.rot = snapAngle(drag.startRot + ((a - drag.startAngle) * 180) / Math.PI, e.shiftKey);
  }
  redraw(part);
});

// Resize from a handle. Corners keep the ratio (Shift frees it, or locks it when the ratio
// lock is off) and are anchored on the opposite corner; side handles stretch one axis.
// Alt resizes from the center.
function resizeLayer(part, l, d, p, e, k) {
  const { f, scale, sx, sy } = d.start, { ux, uy } = d.grip;
  const fromCenter = e.altKey, m = fromCenter ? 1 : 2;
  const hw = f.w / 2, hh = f.h / 2, c = Math.cos(f.rot), sn = Math.sin(f.rot);
  const lx = (p.x - f.cx) * c + (p.y - f.cy) * sn, ly = -(p.x - f.cx) * sn + (p.y - f.cy) * c;
  const ax = fromCenter ? 0 : -ux * hw, ay = fromCenter ? 0 : -uy * hh;
  const minHalf = (4 * dprOf()) / k;
  const free = ux && uy ? ratioLocked === e.shiftKey : true;
  let nhw = hw, nhh = hh;
  if (ux && uy && !free) {
    const vx = ux * hw * m, vy = uy * hh * m;
    let t = ((lx - ax) * vx + (ly - ay) * vy) / (vx * vx + vy * vy);
    t = Math.max(t, minHalf / Math.min(hw, hh));
    const ns = clampScale(scale * t);
    t = ns / scale;
    l.scale = ns;
    nhw = hw * t;
    nhh = hh * t;
  } else {
    if (ux) nhw = Math.max(minHalf, ((lx - ax) * ux) / m);
    if (uy) nhh = Math.max(minHalf, ((ly - ay) * uy) / m);
    l.scale = scale;
    l.sx = (sx * nhw) / hw;
    l.sy = (sy * nhh) / hh;
    if (Math.abs(l.sx - 1) < 1e-3 && Math.abs(l.sy - 1) < 1e-3) l.sx = l.sy = undefined;
  }
  const cxl = fromCenter ? 0 : ax + ux * nhw, cyl = fromCenter ? 0 : ay + uy * nhh;
  Object.assign(l, toLayerPos(part, { x: f.cx + cxl * c - cyl * sn, y: f.cy + cxl * sn + cyl * c }));
}

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (!drag) return;
  if (drag.mode === 'pinch') {
    const [rest] = [...pointers.values()];
    drag = rest ? { mode: 'pan', last: rest } : null;
    return;
  }
  if (pointers.size) return;
  const d = drag;
  drag = null;
  if (d.mode === 'pan') {
    if (d.tap && e.type === 'pointerup') onTap(d.tap);
  } else if (d.moved) {
    if (d.mode === 'move' && d.dropTarget) moveLayerTo(d.l, parts[d.key], parts[d.dropTarget], d.dropAt);
    renderLayers();
    record();
  }
  updateHover(toScreen(e), e);
  drawEditor();
}
editor.addEventListener('pointerup', endPointer);
editor.addEventListener('pointercancel', endPointer);
editor.addEventListener('pointerenter', () => (overBoard = true));
editor.addEventListener('pointerleave', () => {
  overBoard = false;
  if (hover) {
    hover = null;
    drawEditor();
  }
});
// Double-click a layer: fill its whole piece.
editor.addEventListener('dblclick', () => selected() && layerAction('fill'));

// A click on empty space drops the selection; on a piece it also opens the piece menu.
function onTap(tap) {
  if (!tap.key) return deselect();
  selectPart(tap.key);
  deselect();
  openPieceMenu(tap.key, tap.pt);
}

// Wheel over the selected layer resizes it; anywhere else zooms the board (Ctrl = faster,
// which is also what trackpad pinch sends).
editor.addEventListener('wheel', (e) => {
  e.preventDefault();
  const pt = toScreen(e), l = selected();
  if (l && !l.hidden && !e.ctrlKey && !e.metaKey && gripAt(layerBox(state.panel, l), pt, 0)?.kind === 'inside') {
    l.scale = clampScale(l.scale * Math.exp(-e.deltaY * 0.0015));
    redraw(current());
    settleLater(350);
    return;
  }
  setZoom(view.zoom * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), pt.x, pt.y);
}, { passive: false });

// Dropping images puts them on the piece nearest to the drop point, centered there.
editor.ondragover = (e) => {
  e.preventDefault();
  editor.classList.add('over');
};
editor.ondragleave = () => editor.classList.remove('over');
editor.ondrop = (e) => {
  e.preventDefault();
  editor.classList.remove('over');
  const pt = toScreen(e), key = nearestPiece(toBoard(pt));
  selectPart(key);
  loadImages(e.dataTransfer.files, parts[key], toPiece(key, pt));
};
new ResizeObserver(resizeEditor).observe(editor);

// ---------- Keyboard ----------
const NUDGE = { step: 0.002, big: 0.02 }; // fraction of the piece width (1 / 500)
window.addEventListener('keydown', (e) => {
  if (isTyping(e.target) || e.altKey) return;
  if (e.code === 'Space') {
    if (overBoard) {
      e.preventDefault();
      if (!spaceDown) {
        spaceDown = true;
        editor.style.cursor = 'grab';
      }
    }
    return;
  }
  const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
  if (ctrl && key === 'z') {
    e.preventDefault();
    return e.shiftKey ? redo() : undo();
  }
  if (ctrl && key === 'y') {
    e.preventDefault();
    return redo();
  }
  if (ctrl && key === 'd') {
    e.preventDefault();
    return layerAction('duplicate');
  }
  if (ctrl) return;
  if (key === 'escape') {
    hideMenus();
    return deselect();
  }
  if (key === '+' || key === '=') return setZoom(view.zoom * ZOOM.step);
  if (key === '-') return setZoom(view.zoom / ZOOM.step);
  if (key === '0') return zoomFit();
  const l = selected();
  if (!l) return;
  if (key === 'delete' || key === 'backspace') {
    e.preventDefault();
    return layerAction('remove');
  }
  const dir = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, 1], arrowdown: [0, -1] }[key];
  if (!dir) return;
  e.preventDefault();
  const part = current(), step = e.shiftKey ? NUDGE.big : NUDGE.step;
  l.x += dir[0] * step;
  l.y += (dir[1] * step * part.canvas.width) / part.canvas.height;
  redraw(part);
  settleLater(400);
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    spaceDown = false;
    editor.style.cursor = '';
  }
});
window.addEventListener('blur', () => (spaceDown = false));

// ---------- Floating selection bar ----------
// Sits above the selected art (below it when there is no room) with its exact size,
// rotation, arrangement and copy actions.
const ICONS = {
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  unlink: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/><path d="m4 4 16 16"/>',
  rotL: '<path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 4v4h4"/>',
  rotR: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v4h-4"/>',
  center: '<circle cx="12" cy="12" r="3"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/>',
  fill: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  forward: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V6a2 2 0 0 1 2-2h10"/>',
  backward: '<rect x="4" y="4" width="12" height="12" rx="2"/><path d="M20 8v10a2 2 0 0 1-2 2H8"/>',
  duplicate: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/><path d="M14 11v6M11 14h6"/>',
  copyTo: '<path d="M5 12h12"/><path d="m13 6 6 6-6 6"/>',
  remove: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24">${ICONS[name]}</svg>`;

const selBar = document.createElement('div');
selBar.className = 'sel-bar';
selBar.hidden = true;
selBar.innerHTML = `
  <label class="num" title="Largura"><span>L</span><input data-f="w" inputmode="decimal" /><i>%</i></label>
  <button data-a="lock"></button>
  <label class="num" title="Altura"><span>A</span><input data-f="h" inputmode="decimal" /><i>%</i></label>
  <button data-a="unstretch" class="txt" title="Voltar à proporção da imagem">Proporção original</button>
  <span class="sep"></span>
  <button data-a="rotL" title="Girar 90° para a esquerda">${icon('rotL')}</button>
  <label class="num" title="Rotação"><span>R</span><input data-f="r" inputmode="decimal" /><i>°</i></label>
  <button data-a="rotR" title="Girar 90° para a direita">${icon('rotR')}</button>
  <span class="sep"></span>
  <button data-a="center" title="Centralizar">${icon('center')}</button>
  <button data-a="fill" title="Preencher o molde">${icon('fill')}</button>
  <button data-a="forward" title="Trazer pra frente">${icon('forward')}</button>
  <button data-a="backward" title="Mandar pra trás">${icon('backward')}</button>
  <span class="sep"></span>
  <button data-a="duplicate" title="Duplicar aqui (Ctrl+D)">${icon('duplicate')}</button>
  <span class="copy-wrap"><button data-a="copyMenu" title="Copiar para">${icon('copyTo')}<svg class="caret"><use href="#i-chev"/></svg></button><div class="copy-menu" hidden></div></span>
  <button data-a="remove" class="danger" title="Excluir (Del)">${icon('remove')}</button>`;
boardWrap.appendChild(selBar);
const copyMenu = selBar.querySelector('.copy-menu');

selBar.addEventListener('pointerdown', (e) => e.stopPropagation());
selBar.addEventListener('click', (e) => {
  const a = e.target.closest('[data-a]')?.dataset.a;
  if (!a) return;
  if (a === 'lock') {
    ratioLocked = !ratioLocked;
    return placeSelBar();
  }
  if (a === 'copyMenu') {
    const others = PARTS.filter((p) => p.key !== state.panel);
    copyMenu.innerHTML = '<p>Copiar para</p>' + others.map((p) => `<button data-to="${p.key}">${p.label}</button>`).join('') + '<hr /><button data-to="all">Todos os painéis</button>';
    copyMenu.hidden = !copyMenu.hidden;
    return;
  }
  layerAction(a);
});
copyMenu.addEventListener('click', (e) => {
  const to = e.target.closest('[data-to]')?.dataset.to;
  if (!to) return;
  e.stopPropagation();
  copyMenu.hidden = true;
  copyTo(to === 'all' ? PARTS.map((p) => p.key) : [to]);
});
selBar.querySelectorAll('input').forEach((inp) => {
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') inp.blur();
    if (e.key === 'Escape') {
      inp.dataset.cancel = '1';
      inp.blur();
    }
    e.stopPropagation();
  });
  inp.addEventListener('blur', () => {
    const l = selected(), v = Number(inp.value.replace(',', '.'));
    const cancel = inp.dataset.cancel;
    delete inp.dataset.cancel;
    if (!l || cancel || !Number.isFinite(v)) return placeSelBar(true);
    const f = inp.dataset.f, sx = l.sx ?? 1, sy = l.sy ?? 1;
    if (f === 'r') l.rot = ((Math.max(-180, Math.min(180, v)) + 540) % 360) - 180;
    else if (v > 0) {
      const r = Math.min(2000, Math.max(SCALE.min * 100, v)) / 100;
      if (ratioLocked) l.scale = clampScale(r / (f === 'w' ? sx : sy));
      else if (f === 'w') l.sx = r / l.scale;
      else l.sy = r / l.scale;
    }
    redraw(current());
    renderLayers();
    record();
    placeSelBar(true);
  });
});

function placeSelBar(force = false) {
  const l = selected();
  const show = !!l && !l.hidden && !drag;
  if (!show) {
    selBar.hidden = true;
    copyMenu.hidden = true;
    return;
  }
  selBar.hidden = false;
  const sx = l.sx ?? 1, sy = l.sy ?? 1;
  const vals = { w: Math.round(l.scale * sx * 100), h: Math.round(l.scale * sy * 100), r: Math.round(l.rot) };
  selBar.querySelectorAll('input').forEach((inp) => {
    if (force || document.activeElement !== inp) inp.value = vals[inp.dataset.f];
  });
  const lock = selBar.querySelector('[data-a=lock]');
  lock.innerHTML = icon(ratioLocked ? 'link' : 'unlink');
  lock.classList.toggle('on', ratioLocked);
  lock.title = ratioLocked ? 'Proporção travada: os cantos crescem por igual (Shift solta)' : 'Proporção livre: os cantos esticam solto (Shift trava)';
  selBar.querySelector('[data-a=unstretch]').hidden = Math.abs(sx - sy) < 0.005;
  // Axis-aligned bounds of the rotated box, in CSS pixels.
  const dpr = dprOf(), b = layerBox(state.panel, l);
  const ex = Math.abs(b.hw * Math.cos(b.rot)) + Math.abs(b.hh * Math.sin(b.rot));
  const ey = Math.abs(b.hw * Math.sin(b.rot)) + Math.abs(b.hh * Math.cos(b.rot));
  const knob = (b.hh + UI.rotStem * dpr + 10 * dpr) / dpr;
  const cx = b.cx / dpr, top = Math.min((b.cy - ey) / dpr, b.cy / dpr - knob), bottom = (b.cy + ey) / dpr;
  const W = boardWrap.clientWidth - boardInsets().right / dpr, H = boardWrap.clientHeight, bw = selBar.offsetWidth, bh = selBar.offsetHeight, gap = 14;
  const y = top - gap - bh >= 10 ? top - gap - bh : Math.min(bottom + gap, H - bh - 10);
  selBar.style.left = `${Math.min(Math.max(cx - bw / 2, 10), Math.max(10, W - bw - 10))}px`;
  selBar.style.top = `${Math.max(TOP_INSET, y)}px`;
}

// ---------- Piece menu, toasts, shortcuts ----------
const pieceMenu = document.createElement('div');
pieceMenu.className = 'piece-menu';
pieceMenu.hidden = true;
boardWrap.appendChild(pieceMenu);
pieceMenu.addEventListener('pointerdown', (e) => e.stopPropagation());

function openPieceMenu(key, pt) {
  const part = parts[key], dpr = dprOf();
  const at = toPiece(key, pt);
  pieceMenu.innerHTML = `
    <strong>${part.label}</strong>
    <button data-m="image">Pôr imagem aqui</button>
    <label><span>Cor deste painel</span><input type="color" value="${partColor(part)}" /></label>
    <div class="row"><button data-m="whole" class="ghost">Usar na peça toda</button><button data-m="reset" class="ghost">Padrão</button></div>`;
  pieceMenu.hidden = false;
  const W = boardWrap.clientWidth, H = boardWrap.clientHeight;
  pieceMenu.style.left = `${Math.min(pt.x / dpr + 8, W - pieceMenu.offsetWidth - 10)}px`;
  pieceMenu.style.top = `${Math.min(pt.y / dpr + 8, H - pieceMenu.offsetHeight - 10)}px`;
  const color = pieceMenu.querySelector('input');
  color.oninput = () => {
    part.color = color.value;
    redraw(part);
  };
  pieceMenu.querySelector('[data-m=image]').onclick = () => {
    importTarget = { key, at };
    hideMenus();
    layerInput.click();
  };
  pieceMenu.querySelector('[data-m=whole]').onclick = () => {
    const c = color.value;
    for (const p of PARTS) if (!isCollar(p.key)) parts[p.key].color = null;
    state.fabricColor = c;
    document.getElementById('fabricColor').value = c;
    projUniforms.uFabric.value.set(c);
    redrawAll();
    hideMenus();
  };
  pieceMenu.querySelector('[data-m=reset]').onclick = () => {
    part.color = null;
    redraw(part);
    hideMenus();
  };
}

const shortcutsPop = document.createElement('div');
shortcutsPop.className = 'shortcuts-pop';
shortcutsPop.hidden = true;
shortcutsPop.innerHTML = '<strong>Como editar</strong><p>Clique numa arte para editar · arraste para mover ou leve para outro molde · cantos mudam o tamanho, laterais esticam · bolinha gira · clique num molde vazio para pôr imagem ou mudar a cor.</p><strong>Atalhos</strong><dl>' + [
  ['Ctrl+C · Ctrl+V', 'Copiar e colar a arte'],
  ['Ctrl+D', 'Duplicar'],
  ['Del', 'Excluir'],
  ['Ctrl+Z · Ctrl+Shift+Z', 'Desfazer e refazer'],
  ['Setas · Shift', 'Mover 1 · 10 passos'],
  ['Shift no canto', 'Esticar livre / proporcional'],
  ['Alt', 'Puxar pelo centro, mover sem grudar'],
  ['Shift na bolinha', 'Girar de 15° em 15°'],
  ['Arrastar pra outro molde', 'Muda a arte de molde'],
  ['Espaço + arrastar', 'Passear pela folha'],
  ['Ctrl + roda · + · − · 0', 'Zoom'],
  ['Esc', 'Soltar a seleção'],
].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('') + '</dl>';
boardWrap.appendChild(shortcutsPop);

function hideMenus() {
  pieceMenu.hidden = true;
  copyMenu.hidden = true;
  shortcutsPop.hidden = true;
}

const toastEl = document.createElement('div');
toastEl.className = 'board-toast';
toastEl.hidden = true;
boardWrap.appendChild(toastEl);
let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 2400);
}

// Board bar extras: clear, camera follows the piece, shortcuts; knife toggle in the tools.
document.getElementById('clearAll').onclick = clearAll;
const followBtn = document.getElementById('followPanel');
followBtn.classList.toggle('on', followPanel);
followBtn.onclick = () => {
  followPanel = !followPanel;
  followBtn.classList.toggle('on', followPanel);
  toast(followPanel ? 'A câmera vira para o painel que você edita.' : 'Câmera parada ao trocar de painel.');
};
document.getElementById('shortcutsBtn').onclick = (e) => {
  e.stopPropagation();
  const open = shortcutsPop.hidden;
  hideMenus();
  shortcutsPop.hidden = !open;
};
document.addEventListener('pointerdown', (e) => {
  if (!boardWrap.contains(e.target)) hideMenus();
});

// Edit drawer (properties and layers) inside the board; the choice is remembered. It starts
// closed on narrow boards so the sheet keeps its room.
const editBtn = document.getElementById('editBtn');
const DRAWER_KEY = 'mockup3d.editDrawer';
function setDrawer(open, remember = true) {
  editDrawer.hidden = !open;
  // Piece tabs: inside the drawer when it is open, floating over the board otherwise.
  if (open) editDrawer.insertBefore(panelPick, editDrawer.querySelector('.drawer-body'));
  else boardWrap.insertBefore(panelPick, editDrawer);
  editBtn.classList.toggle('on', open);
  boardWrap.style.setProperty('--drawer', open ? `${editDrawer.offsetWidth + 20}px` : '0px');
  if (remember) {
    try {
      localStorage.setItem(DRAWER_KEY, open ? '1' : '0');
    } catch { /* storage unavailable: keep it for this visit only */ }
  }
  drawEditor();
}
editBtn.onclick = () => setDrawer(editDrawer.hidden);
document.getElementById('editClose').onclick = () => setDrawer(false);
{
  let saved = null;
  try {
    saved = localStorage.getItem(DRAWER_KEY);
  } catch { /* ignore */ }
  setDrawer(saved ? saved === '1' : boardWrap.clientWidth >= 640, false);
}

// ---------- Fabric texture ----------
// The weave is a tiled normal map on the printed materials (mesh UVs, repeated `repeat`
// times); "Padrão" keeps each model's own relief. The studio opens on cotton jersey.
const fabric = { name: 'algodao', amount: 0.6, repeat: 40, custom: null };

// setModel stores each material's own relief in userData.defaultRelief before calling this.
function applyFabric() {
  for (const mat of [uvMat, projectedMat]) {
    if (mat.userData.fabricTex) mat.userData.fabricTex.dispose();
    mat.userData.fabricTex = null;
    const d = mat.userData.defaultRelief ?? { map: knitNormal, scale: new THREE.Vector2(0.35, 0.35) };
    if (fabric.name === 'padrao') {
      mat.normalMap = d.map;
      mat.normalScale.copy(d.scale);
    } else {
      const tile = fabric.name === 'custom' ? fabric.custom : weaveTile(fabric.name);
      const t = new THREE.CanvasTexture(tile);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(fabric.repeat, fabric.repeat);
      t.anisotropy = renderer.capabilities.getMaxAnisotropy();
      mat.userData.fabricTex = t;
      mat.normalMap = t;
      mat.normalScale.set(fabric.amount * 1.5, fabric.amount * 1.5);
    }
    mat.needsUpdate = true;
  }
}

const FABRIC_NOTES = {
  padrao: 'Relevo do modelo', algodao: 'Malha jersey', dryfit: 'Microfuros', piquet: 'Colmeia',
  tela: 'Mesh aberto', poliester: 'Trama fechada', canelado: 'Nervuras', custom: 'Sua imagem',
};
const fabricPick = document.getElementById('fabricPick');
for (const [name, label] of Object.entries({ padrao: 'Padrão', ...FABRIC_LABELS, custom: 'Própria' })) {
  const b = document.createElement('button');
  b.innerHTML = `${label}<small>${FABRIC_NOTES[name] ?? ''}</small>`;
  b.dataset.fabric = name;
  b.classList.toggle('on', name === fabric.name);
  b.onclick = () => {
    if (name === 'custom' && !fabric.custom) return document.getElementById('fabricInput').click();
    fabric.name = name;
    fabricPick.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    applyFabric();
  };
  fabricPick.appendChild(b);
}
document.getElementById('fabricAmount').oninput = (e) => {
  fabric.amount = parseFloat(e.target.value);
  for (const mat of [uvMat, projectedMat]) if (mat.userData.fabricTex) mat.normalScale.set(fabric.amount * 1.5, fabric.amount * 1.5);
};
document.getElementById('fabricScale').oninput = (e) => {
  fabric.repeat = parseFloat(e.target.value);
  for (const mat of [uvMat, projectedMat]) mat.userData.fabricTex?.repeat.set(fabric.repeat, fabric.repeat);
};
document.getElementById('fabricUpload').onclick = () => document.getElementById('fabricInput').click();
document.getElementById('fabricInput').onchange = (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file?.type.startsWith('image/')) return;
  const img = new Image();
  img.onload = () => {
    fabric.custom = tileFromImage(img);
    fabricPick.querySelector('[data-fabric=custom]').click();
  };
  img.src = URL.createObjectURL(file);
};


// ---------- Colors / motion / scenery ----------
const colorPop = document.getElementById('colorPop');
const colorsBtn = document.getElementById('colorsBtn');
colorsBtn.onclick = () => {
  colorPop.hidden = !colorPop.hidden;
  colorsBtn.classList.toggle('on', !colorPop.hidden);
};
document.getElementById('fabricColor').oninput = (e) => {
  state.fabricColor = e.target.value;
  projUniforms.uFabric.value.set(e.target.value);
  redrawAll();
};
document.getElementById('collarColor').oninput = (e) => {
  state.collarColor = e.target.value;
  plainMat.color.set(e.target.value);
  projUniforms.uCollarColor.value.set(e.target.value);
  redraw(parts.collar);
  redraw(parts.collar_inner);
};
document.getElementById('innerColor').oninput = (e) => fabricUniforms.uInner.value.set(e.target.value);


document.getElementById('bgColor').oninput = (e) => {
  bgColor.set(e.target.value);
  customBg = true;
  if (!bgImage) scene.background = bgColor;
};
const bgImageInput = document.getElementById('bgImageInput');
document.getElementById('bgImageBtn').onclick = () => bgImageInput.click();
bgImageInput.onchange = () => {
  const file = bgImageInput.files[0];
  if (!file) return;
  new THREE.TextureLoader().load(URL.createObjectURL(file), (t) => {
    t.colorSpace = THREE.SRGBColorSpace;
    bgImage?.dispose();
    bgImage = t;
    scene.background = t;
  });
  bgImageInput.value = '';
};
document.getElementById('bgImageClear').onclick = () => {
  bgImage?.dispose();
  bgImage = null;
  scene.background = customBg ? bgColor : null;
};
document.getElementById('lightsOn').onchange = (e) => [key, rim, hemi].forEach((l) => (l.visible = e.target.checked));
document.getElementById('particlesOn').onchange = (e) => (particles.visible = e.target.checked);
document.getElementById('shadowOn').onchange = (e) => (ground.visible = e.target.checked);

// ---------- Export ----------
const statusEl = document.getElementById('status');
const setStatus = (t) => (statusEl.textContent = t);

function download(blob, name) {
  const a = document.createElement('a');
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Renders one frame at an exact output size, then restores the viewport.
async function renderFrame(w, h, transparent) {
  flushBakes();
  const bg = scene.background;
  scene.background = transparent ? null : exportBackground();
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.render(scene, camera);
  const blob = await new Promise((r) => renderer.domElement.toBlob(r, 'image/png'));
  scene.background = bg;
  resize();
  return blob;
}

const formatSel = document.getElementById('format');
const transparentChk = document.getElementById('transparent');

document.getElementById('snapshot').onclick = async () => {
  const [w, h] = FORMATS[formatSel.value];
  download(await renderFrame(w, h, transparentChk.checked), 'mockup.png');
};

document.getElementById('photoshoot').onclick = async () => {
  if (!shootPick.size) return setStatus('Selecione ao menos 1 enquadramento.');
  const [w, h] = FORMATS[formatSel.value];
  const saved = { pos: camera.position.clone(), target: controls.target.clone() };
  const zip = new JSZip();
  let i = 1;
  for (const name of shootPick) {
    setStatus(`Fotografando ${PRESETS[name].label}…`);
    goToPreset(name, true);
    controls.update();
    zip.file(`${String(i++).padStart(2, '0')}-${name}.png`, await renderFrame(w, h, transparentChk.checked));
  }
  camera.position.copy(saved.pos);
  controls.target.copy(saved.target);
  setStatus('Compactando…');
  download(await zip.generateAsync({ type: 'blob' }), 'ensaio-mockup.zip');
  setStatus('Ensaio pronto.');
};

const recSeconds = document.getElementById('recSeconds');
recSeconds.oninput = () => (document.getElementById('recSecondsOut').textContent = `${recSeconds.value}s`);

// 360° turntable as an MP4 (H.264) of at most ~4-5 MB. Every frame is rendered and encoded
// one by one (WebCodecs + mp4-muxer), so the video is smooth whatever the machine's frame
// rate, and the bitrate is set from the duration so the file lands near VIDEO_TARGET_BYTES.
const VIDEO_FPS = 30;
const VIDEO_TARGET_BYTES = 4.2e6, VIDEO_MAX_BYTES = 5e6, VIDEO_MAX_BITRATE = 6e6;
const recStatusEl = document.getElementById('recStatus');
const recProgress = document.getElementById('recProgress');
const setRecStatus = (t) => (recStatusEl.textContent = t);
const nextFrame = () => new Promise((r) => setTimeout(r, 0));

// First H.264 profile the browser can encode at this size (High, Main, then Baseline).
async function videoConfig(w, h, bitrate) {
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42002a']) {
    for (const bitrateMode of ['constant', 'variable']) {
      const config = { codec, width: w, height: h, bitrate, bitrateMode, framerate: VIDEO_FPS, latencyMode: 'quality', avc: { format: 'avc' } };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
      } catch { /* try the next one */ }
    }
  }
  return null;
}

// Renders and encodes the full turn; returns the MP4 bytes.
async function encodeTurntable(w, h, seconds, bitrate, onProgress) {
  const config = await videoConfig(w, h, Math.round(bitrate));
  if (!config) throw new Error('codec');
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: 'avc', width: w, height: h, frameRate: VIDEO_FPS }, fastStart: 'in-memory' });
  let failure = null;
  const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (failure = e) });
  encoder.configure(config);

  const frames = Math.round(seconds * VIDEO_FPS);
  const target = controls.target.clone();
  const offset = camera.position.clone().sub(target);
  const up = new THREE.Vector3(0, 1, 0);
  const liveBackground = scene.background;
  scene.background = exportBackground();
  for (let i = 0; i < frames && !failure; i++) {
    // Full turn that starts and ends softly, coming 3.5% closer halfway round.
    const k = easeInOut(i / frames);
    const off = offset.clone().applyAxisAngle(up, k * Math.PI * 2);
    camera.position.copy(target).add(off.multiplyScalar(1 - Math.sin(k * Math.PI) * 0.035));
    camera.lookAt(target);
    advanceScene(1 / VIDEO_FPS);
    flushBakes();
    renderer.render(scene, camera);
    const frame = new VideoFrame(renderer.domElement, { timestamp: Math.round((i * 1e6) / VIDEO_FPS), duration: Math.round(1e6 / VIDEO_FPS) });
    encoder.encode(frame, { keyFrame: i % (VIDEO_FPS * 2) === 0 });
    frame.close();
    while (encoder.encodeQueueSize > 4) await nextFrame();
    if (i % 6 === 0) {
      onProgress(i / frames);
      await nextFrame();
    }
  }
  scene.background = liveBackground;
  if (failure) throw failure;
  await encoder.flush();
  encoder.close();
  muxer.finalize();
  // Leave the camera where the turn started.
  camera.position.copy(target).add(offset);
  camera.lookAt(target);
  return muxer.target.buffer;
}

document.getElementById('record').onclick = async () => {
  if (state.recording) return;
  if (!window.VideoEncoder) return setRecStatus('Este navegador não grava MP4. Use Chrome, Edge ou Safari atualizados.');
  const seconds = Number(recSeconds.value);
  const [w, h] = VIDEO_FORMATS[document.getElementById('recFormat').value];
  const btn = document.getElementById('record');
  state.recording = true;
  btn.disabled = true;
  controls.enabled = false;
  camTween = null;
  renderer.setAnimationLoop(null);
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  document.getElementById('recBadge').hidden = false;
  recProgress.hidden = false;
  const progress = (pass) => (p) => {
    recProgress.style.setProperty('--p', `${Math.round(p * 100)}%`);
    setRecStatus(`${pass}… ${Math.round(p * 100)}%`);
  };
  try {
    let bitrate = Math.min(VIDEO_MAX_BITRATE, (VIDEO_TARGET_BYTES * 8) / seconds);
    let mp4 = await encodeTurntable(w, h, seconds, bitrate, progress('Gravando'));
    // Encoders may overshoot the bitrate a little: one more pass, scaled down, if it passed 5 MB.
    if (mp4.byteLength > VIDEO_MAX_BYTES) {
      bitrate *= (VIDEO_TARGET_BYTES / mp4.byteLength) * 0.95;
      mp4 = await encodeTurntable(w, h, seconds, bitrate, progress('Ajustando o tamanho'));
    }
    download(new Blob([mp4], { type: 'video/mp4' }), 'mockup-360.mp4');
    setRecStatus(`Vídeo pronto: ${(mp4.byteLength / 1e6).toFixed(1)} MB, ${w}×${h}, ${seconds}s.`);
  } catch (e) {
    console.error(e);
    setRecStatus('Não foi possível gravar o vídeo neste navegador.');
  } finally {
    state.recording = false;
    btn.disabled = false;
    controls.enabled = !document.getElementById('camLock').checked;
    document.getElementById('recBadge').hidden = true;
    recProgress.hidden = true;
    resize();
    clock.getDelta();
    renderer.setAnimationLoop(tick);
  }
};

// ---------- Tabs ----------
const navButtons = document.querySelectorAll('#nav [data-tab]');
// Accordion: each menu item unfolds its options right below it; opening one closes the
// others, clicking the open one folds it.
navButtons.forEach((b) => {
  b.onclick = () => {
    const opening = !b.classList.contains('on');
    navButtons.forEach((x) => {
      const open = opening && x === b;
      x.classList.toggle('on', open);
      x.parentElement.classList.toggle('open', open);
      x.parentElement.querySelector('[data-pane]').hidden = !open;
    });
    document.getElementById('crumb').textContent = opening ? b.querySelector('.lbl').textContent.trim() : 'Studio';
    if (opening && b.dataset.tab === 'art') resizeEditor();
    if (opening) b.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
});

// Top bar shortcuts reuse the export pane's actions.
document.getElementById('quickPng').onclick = () => document.getElementById('snapshot').click();
document.getElementById('quickShoot').onclick = () => document.getElementById('photoshoot').click();
document.getElementById('quickRecord').onclick = () => document.getElementById('record').click();

// Test hook for automated calibration checks (open the page with ?debug).
if (new URLSearchParams(location.search).has('debug')) window.__studio = { camera, controls, goToPreset, FIT, parts, state, board, history, view, molds, layerBox, pieceScreen, dprOf };

// ---------- Loop ----------
function resize() {
  if (state.recording) return;
  const { clientWidth: w, clientHeight: h } = container;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
// The viewport is a card in a flex layout, so track the element rather than the window.
new ResizeObserver(resize).observe(container);
resize();
redrawAll();
renderLayers();
resizeEditor();
record();

// Every slider gets a filled track (--p) and a percentage readout. Values are also set
// from code (selecting a layer), so readouts are refreshed from the render loop.
const ranges = [...document.querySelectorAll('input[type=range]')].map((r) => {
  const out = document.createElement('output');
  out.className = 'pct';
  r.after(out);
  return { r, out, last: null };
});
function syncRanges() {
  for (const s of ranges) {
    if (s.r.value === s.last) continue;
    s.last = s.r.value;
    const pct = Math.round(((s.r.value - s.r.min) / (s.r.max - s.r.min)) * 100);
    s.r.style.setProperty('--p', `${pct}%`);
    s.out.textContent = `${pct}%`;
  }
}

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const camSph = new THREE.Spherical();
// Garment motion modes, as in Subli AI's studio (y as a share of the garment height, angles
// in radians): breathing, a 360° turn every 5 s and a look around.
const MOTIONS = {
  static: () => ({ y: 0, rx: 0, ry: 0, rz: 0 }),
  idle: (t) => ({ y: Math.sin(t * 1.2) * 0.01, rx: 0, ry: Math.sin(t * 0.4) * 0.08, rz: Math.sin(t * 0.9) * 0.015 }),
  spin: (t) => ({ y: Math.sin(t) * 0.008, rx: 0, ry: t * ((Math.PI * 2) / 5), rz: 0 }),
  look: (t) => ({ y: 0, rx: Math.sin(t * 0.4) * 0.05, ry: Math.sin(t * 0.6) * 0.6, rz: 0 }),
};
// Turning by hand (Subli's drag model): a horizontal drag turns the garment, not the camera. The turn follows the finger with a smoothed velocity and keeps
// coasting after release, slowing down by 1.8/s until it stops.
const SPIN = { smoothing: 0.35, decayPerS: 1.8, stopVelocity: 0.04, maxVelocity: 12 };
let motionYaw = 0;
function turnByHand(delta, dt, dragging) {
  const s = spinYaw;
  if (dragging) {
    const v = dt > 0 ? THREE.MathUtils.clamp(delta / dt, -SPIN.maxVelocity, SPIN.maxVelocity) : s.velocity;
    s.yaw += delta;
    s.velocity += (v - s.velocity) * SPIN.smoothing;
  } else {
    const v = s.velocity * Math.exp(-SPIN.decayPerS * dt);
    s.velocity = Math.abs(v) < SPIN.stopVelocity ? 0 : v;
    s.yaw += s.velocity * dt;
  }
}
const clock = new THREE.Clock();
let motionTime = 0;
let fpsFrames = 0, fpsAt = performance.now();

// Garment motion and floating particles, one step of dt seconds (also used frame by frame
// by the 360° video).
function advanceScene(dt) {
  motionTime += dt * state.speed;
  // Garment motion, eased towards its target so changing modes never jumps.
  const pose = MOTIONS[state.motion](motionTime);
  const blend = 1 - Math.exp(-dt * 3);
  const dYaw = Math.atan2(Math.sin(pose.ry - motionYaw), Math.cos(pose.ry - motionYaw));
  rig.position.y += (pose.y * modelHeight - rig.position.y) * blend;
  rig.rotation.x += (pose.rx - rig.rotation.x) * blend;
  motionYaw += state.motion === 'spin' && Math.abs(dYaw) < 0.5 ? dYaw : dYaw * blend;
  rig.rotation.y = motionYaw + spinYaw.yaw;
  rig.rotation.z += (pose.rz - rig.rotation.z) * blend;
  rig.updateMatrixWorld();

  if (particles.visible) {
    const pos = particles.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) pos.setY(i, (pos.getY(i) + dt * 0.05) % 3.2);
    pos.needsUpdate = true;
  }
}

function tick() {
  const dt = Math.min(clock.getDelta(), 0.1);
  flushBakes();
  syncRanges();
  if (++fpsFrames === 30) {
    const now = performance.now();
    document.getElementById('fps').textContent = `${Math.round(30000 / (now - fpsAt))} fps`;
    fpsAt = now;
    fpsFrames = 0;
    updateCoverage();
  }
  advanceScene(dt);

  if (camTween) {
    const c = camTween;
    c.t = Math.min(1, c.t + dt / c.dur);
    const k = easeInOut(c.t);
    controls.target.lerpVectors(c.fromTarget, c.target, k);
    camSph.set(
      THREE.MathUtils.lerp(c.from.radius, c.dest.radius, k),
      THREE.MathUtils.lerp(c.from.phi, c.dest.phi, k),
      c.from.theta + c.dTheta * k,
    );
    camera.position.setFromSpherical(camSph).add(controls.target);
    // The hand-given turn eases back to the front with the camera (ease-out, as Subli).
    if (spinYaw.from !== null) spinYaw.yaw = spinYaw.from * (1 - c.t) ** 3;
    if (c.t >= 1) {
      camTween = null;
      spinYaw.from = null;
    }
  }
  // OrbitControls turns the camera; take its horizontal part back and give it to the
  // garment instead, so dragging spins the shirt.
  const thetaBefore = camSph.setFromVector3(camera.position.clone().sub(controls.target)).theta;
  controls.update();
  if (!camTween) {
    const off = camera.position.clone().sub(controls.target);
    const delta = Math.atan2(Math.sin(camSph.setFromVector3(off).theta - thetaBefore), Math.cos(camSph.theta - thetaBefore));
    const dragging = controls._pointers.length > 0;
    if (delta || dragging) {
      off.applyAxisAngle(THREE.Object3D.DEFAULT_UP, -delta);
      camera.position.copy(controls.target).add(off);
      camera.lookAt(controls.target);
    }
    // Moving the camera to the left turns the garment the other way round.
    turnByHand(dragging ? -delta : 0, dt, dragging);
  }
  renderer.render(scene, camera);
}
renderer.setAnimationLoop(tick);
