// Shrinks a shirt GLB for the studio: drops the unused base color texture (the print
// canvas replaces it) and re-encodes the remaining maps as 2048px WebP. Encoding runs
// in a Chrome tab over CDP because sharp/libvips fails on this machine.
//
// Usage: node scripts/optimize-model.mjs <in.glb> <out.glb> <cdpPageId>
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP } from '@gltf-transform/extensions';
import { prune } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const [input, output, pageId] = process.argv.slice(2);
const SIZE = 2048;

const ws = new WebSocket(`ws://127.0.0.1:9222/devtools/page/${pageId}`);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  pending.get(d.id)?.(d);
  pending.delete(d.id);
};
const evaluate = (expression) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, (d) => (d.result?.exceptionDetails ? reject(new Error(d.result.exceptionDetails.text)) : resolve(d.result.result.value)));
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
});

async function toWebp(bytes, mime) {
  const b64 = Buffer.from(bytes).toString('base64');
  const out = await evaluate(`(async () => {
    const blob = await (await fetch('data:${mime};base64,${b64}')).blob();
    const bmp = await createImageBitmap(blob, { resizeWidth: ${SIZE}, resizeHeight: ${SIZE}, resizeQuality: 'high', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const c = new OffscreenCanvas(${SIZE}, ${SIZE});
    c.getContext('2d').drawImage(bmp, 0, 0);
    const webp = await c.convertToBlob({ type: 'image/webp', quality: 0.9 });
    const buf = new Uint8Array(await webp.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  })()`);
  return new Uint8Array(Buffer.from(out, 'base64'));
}

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(input);

for (const material of doc.getRoot().listMaterials()) material.setBaseColorTexture(null);
await doc.transform(prune());

doc.createExtension(EXTTextureWebP).setRequired(true);
for (const texture of doc.getRoot().listTextures()) {
  const before = texture.getImage().byteLength;
  texture.setImage(await toWebp(texture.getImage(), texture.getMimeType())).setMimeType('image/webp');
  texture.setURI(texture.getURI().replace(/\.png$/i, '.webp'));
  console.log(`${texture.getName()}: ${(before / 1e6).toFixed(1)} MB -> ${(texture.getImage().byteLength / 1e6).toFixed(1)} MB`);
}

await io.write(output, doc);
ws.close();
