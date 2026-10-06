/** Compare Calc edit origins through real raster and Graphite paintTile output. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { EditorTransport } from '../packages/entry/src/editor-transport.ts';
import { nativeEnvironment } from '../packages/entry/src/native.ts';
import { calcEditFixture } from '../test/calc-edit-fixtures.mjs';
const { PNG } = createRequire(import.meta.url)('pngjs');
assert.equal(process.argv.length, 4, 'Usage: node --import tsx/esm scripts/verify-calc-edit-alignment.mjs <native-package> <output-parent>');
const runtime = resolve(process.argv[2]), parent = resolve(process.argv[3]);
await mkdir(parent, { recursive: true });
const output = await mkdtemp(parent + '/calc-edit-alignment-');
const manifest = JSON.parse(await readFile(runtime + '/prebuilds.json', 'utf8'));
const program = resolve(runtime, manifest.engine.programDirectory);
const cases = [];
for (const alignment of ['top', 'center', 'bottom', undefined])
  for (const multiline of [false, true]) cases.push({ alignment, multiline, rowHeight: alignment || multiline ? 90 : 36 });
cases.push({ alignment: 'bottom', multiline: true, rowHeight: 18, overflow: true });
cases.push({ multiline: true, rowHeight: 36, overflow: true });
const results = [], failures = [];
for (const backend of ['raster', 'graphite']) for (const fixture of cases) {
  const name = `${backend}-${fixture.alignment ?? 'default'}-${fixture.multiline ? 'multi' : 'single'}-${fixture.rowHeight}`;
  const dir = output + '/' + name, profile = dir + '/profile';
  await mkdir(profile, { recursive: true });
  await writeFile(dir + '/input.xlsx', calcEditFixture(fixture));
  const transport = new EditorTransport(resolve(runtime, manifest.engine.executable), ['--operation', 'edit', '--render-backend', backend, '--program-directory', program, '--input-path', dir + '/input.xlsx', '--scratch-directory', dir, '--profile-directory', profile, '--writable', 'true', '--max-output-bytes', '67108864', '--max-image-resolution', '4096'], nativeEnvironment(profile, program), 30000, 4096 * 4096 * 4, new AbortController().signal, 128 * 1024 * 1024);
  let stage = 'open';
  const events = [], images = [];
  transport.onEvent(event => events.push({ stage, ...event }));
  const key = async code => { for (const type of [0, 1]) await transport.request({ op: 'key', type, key: code, character: 0 }); };
  const enter = async () => { for (const type of [0, 1]) await transport.request({ op: 'mouse', type, x: 450, y: 1800 + Math.min(fixture.rowHeight * 10, 300), count: 2, buttons: 1, modifiers: 0 }); };
  const capture = async (label, scale = 1) => {
    stage = label;
    const width = Math.round(960 * scale), height = Math.round(600 * scale);
    await transport.request({ op: 'viewport', x: 0, y: 0, width: 14400, height: 9000, pixelSize: width, twipSize: 14400 });
    await new Promise(done => setTimeout(done, 40));
    const frame = await transport.request({ op: 'paint', x: 0, y: 0, width: 14400, height: 9000, pixelWidth: width, pixelHeight: height });
    const pixels = Buffer.from(frame.pixels);
    await writeFile(`${dir}/${label}.png`, PNG.sync.write({ width, height, data: pixels }));
    const rows = [];
    for (let y = Math.ceil(121 * scale); y < Math.min(height, Math.ceil(440 * scale)); y++) {
      let count = 0;
      for (let x = Math.ceil(3 * scale); x < Math.ceil(145 * scale); x++) {
        const p = (y * width + x) * 4;
        if (pixels[p] < 90 && pixels[p + 1] < 90 && pixels[p + 2] < 90) count++;
      }
      if (count > 2 * scale) rows.push(y);
    }
    assert(rows.length > 0, `${name}/${label}: missing text pixels`);
    const result = { label, scale, minY: rows[0] / scale, maxY: rows.at(-1) / scale, darkRows: rows.length };
    images.push(result); return result;
  };
  try {
    await transport.opened();
    await transport.request({ op: 'command', command: '.uno:GoToCell', arguments: JSON.stringify({ ToPoint: { type: 'string', value: 'A2' } }) });
    const before = {};
    for (const scale of [1, 1.5, 2]) before[scale] = await capture(`before-${scale}`, scale);
    await capture('before-reset');
    stage = 'enter'; await enter();
    for (const scale of [1, 1.5, 2, 1]) {
      const edited = await capture(`editing-${scale}-${images.length}`, scale);
      if (fixture.overflow && (edited.minY < 120 || edited.minY > 128))
        failures.push({ name, scale, reason: 'overflow did not use the cell top', edited });
      if (!fixture.overflow && Math.abs(edited.minY - before[scale].minY) > 2)
        failures.push({ name, scale, reason: 'edit origin moved', before: before[scale], edited });
    }
    stage = 'escape'; await key(1281);
    const canceled = await capture('canceled');
    if (Math.abs(canceled.minY - before[1].minY) > 1) failures.push({ name, reason: 'Escape changed output origin', canceled, before: before[1] });
    stage = 'reenter'; await enter(); await capture('reentered');
    stage = 'commit'; await key(1280);
    const committed = await capture('committed');
    if (Math.abs(committed.minY - before[1].minY) > 1) failures.push({ name, reason: 'Enter changed output origin', committed, before: before[1] });
    stage = 'growth-enter'; await transport.request({ op: 'command', command: '.uno:GoToCell', arguments: JSON.stringify({ ToPoint: { type: 'string', value: 'A2' } }) }); await enter();
    await transport.request({ op: 'paste', mime: 'text/plain;charset=utf-8', text: '\nLine2\nLine3\nLine4\nLine5\nLine6' });
    const grown = await capture('grown');
    if (grown.darkRows <= before[1].darkRows) failures.push({ name, reason: 'growing edit text was clipped', grown, before: before[1] });
    stage = 'growth-escape'; await key(1281);
    const growthCanceled = await capture('growth-canceled');
    if (Math.abs(growthCanceled.minY - before[1].minY) > 1 || Math.abs(growthCanceled.maxY - before[1].maxY) > 1)
      failures.push({ name, reason: 'Escape did not restore the pre-growth cell', growthCanceled, before: before[1] });
    results.push({ name, backend, fixture, images, cursorEvents: events.filter(event => event.kind === 'callback' && [1, 5].includes(event.type)) });
    await writeFile(dir + '/events.json', JSON.stringify(events, null, 2) + '\n');
  } finally { await transport.close(); }
}
for (const backend of ['raster', 'graphite']) for (const multiline of [false, true]) {
  const positions = ['top', 'center', 'bottom'].map(alignment => results.find(result => result.backend === backend && result.fixture.alignment === alignment && result.fixture.multiline === multiline && !result.fixture.overflow).images[0].minY);
  assert(positions[0] + 8 < positions[1] && positions[1] + 8 < positions[2], 'Alignment fixtures must paint distinct vertical origins');
}
await writeFile(output + '/results.json', JSON.stringify({ engineSha256: createHash('sha256').update(await readFile(resolve(runtime, manifest.engine.executable))).digest('hex'), results, failures }, null, 2) + '\n');
console.log(output);
console.log(JSON.stringify(failures, null, 2));
assert.equal(failures.length, 0, 'Calc editing alignment or growth regression');
