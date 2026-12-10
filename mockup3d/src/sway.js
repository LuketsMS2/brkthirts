// Fabric sway: a light, soft cloth motion instead of a full cloth simulation.
//
// The garment is split in three regions (body, left sleeve, right sleeve). Each one is a
// damped spring whose state (a 3D offset, in metres of mesh space) is pushed by a slow
// breeze (three gentle sine gusts in different directions) and by inertia when the garment
// itself moves (idle, look-around, spin). The vertex shader moves every vertex by its
// region's offset times its looseness weight (aSway.x), which is 0 at the shoulders, collar
// and armholes and grows towards the hem and the cuffs, so seams never open. A small ripple
// travelling around the hem keeps the cloth from moving as one block.
import * as THREE from 'three';

export const SWAY = {
  regions: {
    // looseFrom: fraction of the body height (from the hem) above which the cloth is held.
    body: { looseFrom: 0.66, power: 1.4, slack: 0.055, hertz: 0.85, damping: 0.42, breeze: 2, inertia: 0.8 },
    sleeve: { power: 1, slack: 0.065, hertz: 1.05, damping: 0.38, breeze: 6, inertia: 1.1 },
  },
  // Breeze: direction (mesh space), strength (m/s² at full sway), frequency, phase.
  gusts: [
    { dir: [1, 0, 0.35], amp: 0.24, hz: 0.15, phase: 0 },
    { dir: [-0.3, 0, 1], amp: 0.14, hz: 0.27, phase: 1.3 },
    { dir: [1, 0, -0.5], amp: 0.06, hz: 0.45, phase: 2.1 },
  ],
  ripple: 0.006, // metres of flutter around the hem at full sway
  step: 1 / 60,
};

const REGION = { body: 0, sleeveLeft: 1, sleeveRight: 2 };

// Lowest point where a sleeve meets the body: sleeve vertices within 4 mm of a body vertex.
function armpitY(bodyMeshes, sleeveMeshes) {
  const cell = 0.01, grid = new Map();
  const keyOf = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (const o of bodyMeshes) {
    const p = o.geometry.getAttribute('position');
    for (let i = 0; i < p.count; i++) {
      const k = keyOf(p.getX(i), p.getY(i), p.getZ(i));
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(p.getX(i), p.getY(i), p.getZ(i));
    }
  }
  let low = Infinity;
  for (const o of sleeveMeshes) {
    const p = o.geometry.getAttribute('position');
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      if (y >= low) continue;
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
      search: for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
        const list = grid.get(`${cx + a},${cy + b},${cz + c}`);
        if (!list) continue;
        for (let j = 0; j < list.length; j += 3) {
          if ((list[j] - x) ** 2 + (list[j + 1] - y) ** 2 + (list[j + 2] - z) ** 2 < 0.004 ** 2) {
            low = y;
            break search;
          }
        }
      }
    }
  }
  return low;
}

// Writes aSway = (looseness weight, region) on every mesh (geometry already in mesh space)
// and returns the reference points the springs feel inertia at.
export function setSwayWeights(model, atlas) {
  const meshes = [];
  model.traverse((o) => o.isMesh && meshes.push(o));
  const side = (o) => {
    o.geometry.computeBoundingBox();
    const c = o.geometry.boundingBox.getCenter(new THREE.Vector3());
    return c.x >= 0 ? REGION.sleeveLeft : REGION.sleeveRight;
  };
  const regionOf = (o) => {
    if (!atlas) return REGION.body;
    if (/^pc_sleeve_left/.test(o.name)) return REGION.sleeveLeft;
    if (/^pc_sleeve_right/.test(o.name)) return REGION.sleeveRight;
    if (/^pc_cuff/.test(o.name)) return side(o);
    return REGION.body;
  };
  const box = (list) => list.reduce((b, o) => (o.geometry.computeBoundingBox(), b.union(o.geometry.boundingBox)), new THREE.Box3());
  const body = meshes.filter((o) => regionOf(o) === REGION.body && (!atlas || /^pc_(front|back)/.test(o.name)));
  const bodyBox = box(body.length ? body : meshes);
  const bottom = bodyBox.min.y, height = bodyBox.max.y - bottom;
  let yLoose = bottom + SWAY.regions.body.looseFrom * height;
  const sleeves = { [REGION.sleeveLeft]: [], [REGION.sleeveRight]: [] };
  for (const o of meshes) if (regionOf(o) !== REGION.body) sleeves[regionOf(o)].push(o);
  const sleeveOuter = meshes.filter((o) => /^pc_sleeve_(left|right)$/.test(o.name));
  if (atlas && sleeveOuter.length) {
    const front = meshes.filter((o) => /^pc_(front|back)$/.test(o.name));
    // Hold the cloth from just under the armpit up, so the armhole seams never move.
    yLoose = Math.min(yLoose, armpitY(front, sleeveOuter) - 0.01);
  }
  const sleeveBottom = {};
  for (const r of [REGION.sleeveLeft, REGION.sleeveRight]) if (sleeves[r].length) sleeveBottom[r] = box(sleeves[r]).min.y;

  const B = SWAY.regions.body, S = SWAY.regions.sleeve;
  // Some parts (zipper hardware) keep their own node transform: weigh them where they really
  // sit on the garment, not at their local origin.
  model.updateMatrixWorld(true);
  const toModel = new THREE.Matrix4(), modelInv = model.matrixWorld.clone().invert(), v = new THREE.Vector3();
  for (const o of meshes) {
    const r = regionOf(o), p = o.geometry.getAttribute('position');
    const a = new Float32Array(p.count * 2);
    toModel.multiplyMatrices(modelInv, o.matrixWorld);
    for (let i = 0; i < p.count; i++) {
      const y = v.fromBufferAttribute(p, i).applyMatrix4(toModel).y;
      let w;
      if (r === REGION.body) w = Math.max(0, (yLoose - y) / (yLoose - bottom)) ** B.power;
      else w = Math.min(1, Math.max(0, (yLoose - y) / (yLoose - sleeveBottom[r]))) ** S.power;
      a[i * 2] = w;
      a[i * 2 + 1] = r;
    }
    o.geometry.setAttribute('aSway', new THREE.BufferAttribute(a, 2));
  }
  const cx = (bodyBox.min.x + bodyBox.max.x) / 2, cz = (bodyBox.min.z + bodyBox.max.z) / 2;
  const refs = [new THREE.Vector3(cx, bottom, cz)];
  for (const r of [REGION.sleeveLeft, REGION.sleeveRight]) {
    const b = sleeves[r].length ? box(sleeves[r]) : null;
    refs.push(b ? b.getCenter(new THREE.Vector3()).setY(b.min.y) : refs[0].clone());
  }
  return { refs, axis: new THREE.Vector2(cx, cz) };
}

// Springs for the three regions. update() advances at a fixed 60 Hz and writes the offsets
// into the shader uniforms.
export function createSway(uniforms) {
  const state = [0, 1, 2].map(() => ({ x: new THREE.Vector3(), v: new THREE.Vector3() }));
  const prev = [0, 1, 2].map(() => []); // last two reference positions (mesh units)
  let refs = null, acc = 0, time = 0;
  const wind = new THREE.Vector3(), force = new THREE.Vector3(), a = new THREE.Vector3(), tmp = new THREE.Vector3();
  const inv = new THREE.Matrix4(), turn = new THREE.Matrix3(), out = [uniforms.uSwayBody.value, uniforms.uSwaySleeveL.value, uniforms.uSwaySleeveR.value];

  function reset(nextRefs) {
    refs = nextRefs;
    state.forEach((s) => { s.x.set(0, 0, 0); s.v.set(0, 0, 0); });
    prev.forEach((p) => (p.length = 0));
    out.forEach((o) => o.set(0, 0, 0));
  }

  // rigMatrix: the rig's world matrix; meshScale: world units per mesh metre.
  function update(dt, amount, rigMatrix, meshScale) {
    if (!refs) return;
    acc = Math.min(acc + dt, 0.25);
    inv.copy(rigMatrix).invert();
    turn.setFromMatrix4(inv); // rotation only: the rig is never scaled
    while (acc >= SWAY.step) {
      acc -= SWAY.step;
      time += SWAY.step;
      const h = SWAY.step;
      // Breeze, in the garment's own frame (it turns with the rig).
      wind.set(0, 0, 0);
      for (const g of SWAY.gusts) {
        const k = amount * g.amp * Math.sin(2 * Math.PI * g.hz * time + g.phase);
        wind.add(tmp.set(...g.dir).normalize().multiplyScalar(k));
      }
      wind.applyMatrix3(turn);
      state.forEach((s, i) => {
        const P = i === 0 ? SWAY.regions.body : SWAY.regions.sleeve;
        // Inertia: acceleration of the region's reference point, seen from the garment.
        const p = refs[i].clone().multiplyScalar(meshScale).applyMatrix4(rigMatrix);
        const hist = prev[i];
        a.set(0, 0, 0);
        if (hist.length === 2) {
          a.copy(p).sub(hist[1]).multiplyScalar(-2).add(hist[0]).add(p).divideScalar(h * h);
          // World units -> mesh metres, in the garment's frame; jolts (preset jumps) are capped.
          a.applyMatrix3(turn).divideScalar(meshScale).clampLength(0, 2);
        }
        hist.push(p);
        if (hist.length > 2) hist.shift();
        const w = 2 * Math.PI * P.hertz;
        force.copy(wind).multiplyScalar(P.breeze).addScaledVector(a, -P.inertia * Math.min(1, amount * 2));
        force.addScaledVector(s.x, -w * w).addScaledVector(s.v, -2 * P.damping * w);
        s.v.addScaledVector(force, h);
        s.x.addScaledVector(s.v, h);
        // Soft limit: the cloth never travels further than its slack.
        const max = P.slack * Math.max(amount, 0.05), len = s.x.length();
        if (len > max) s.x.multiplyScalar(max / len + (1 - max / len) * 0.1);
        s.x.y *= 0.3; // the hem mostly swings sideways, barely lifts
      });
    }
    state.forEach((s, i) => out[i].copy(s.x));
    uniforms.uSwayRipple.value = SWAY.ripple * amount;
  }
  return { reset, update };
}
