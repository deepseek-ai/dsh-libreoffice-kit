/** Verify native text/IME/formula commits resize automatic rows and preserve fixed rows. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EditorTransport } from '../packages/entry/src/editor-transport.ts';
import { nativeEnvironment } from '../packages/entry/src/native.ts';
const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');
assert.equal(process.argv.length, 5, 'Usage: node --import tsx/esm scripts/verify-calc-input-height.mjs <native-package> <output-parent> <font-file>');
const [runtime, parent, font] = process.argv.slice(2).map(path => resolve(path));
await mkdir(parent, { recursive: true });
const output = await mkdtemp(resolve(parent, 'calc-input-height-'));
const manifest = JSON.parse(await readFile(resolve(runtime, 'prebuilds.json'), 'utf8'));
assert.equal(manifest.platform, `${process.platform}-${process.arch}`);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = await readFile(new URL('../test/fixtures/color-blocks.xlsx', import.meta.url));
const routes = [{ name: 'text', row: 3, text: 'Office normal input' },
  { name: 'ime', row: 4, text: 'Office composition input' },
  { name: 'formula', row: 5, text: '=1+2' }];
const results = [], failures = [];
for (const backend of ['raster', 'graphite']) for (const manual of [false, true]) for (const scale of [1, 1.5, 2]) {
  const name = `${backend}-${manual ? 'fixed' : 'automatic'}-${scale}`;
  const dir = resolve(output, name), input = resolve(dir, 'input.xlsx');
  await mkdir(dir);
  const files = unzipSync(fixture);
  let sheet = strFromU8(files['xl/worksheets/sheet1.xml']).replace('</sheetViews>', '</sheetViews><sheetFormatPr defaultRowHeight="12.8"/>');
  if (manual) sheet = sheet.replace('</sheetData>', routes.map(({ row }) => `<row r="${row}" ht="12.8" customHeight="1"/>`).join('') + '</sheetData>');
  files['xl/worksheets/sheet1.xml'] = strToU8(sheet);
  await writeFile(input, zipSync(files));
  const pixels = Math.round(512 * scale), rectangle = { x: 0, y: 0, width: 7680, height: 7680 };
  const events = [], stages = [];
  const open = async (path, suffix) => {
    const profile = resolve(dir, suffix);
    await mkdir(profile);
    const program = resolve(runtime, manifest.engine.programDirectory);
    const transport = new EditorTransport(resolve(runtime, manifest.engine.executable), ['--operation', 'edit', '--render-backend', backend,
      '--program-directory', program, '--input-path', path, '--scratch-directory', dir, '--profile-directory', profile,
      '--font-file', font, '--writable', 'true', '--max-output-bytes', '67108864', '--max-image-resolution', '4096'],
      nativeEnvironment(profile, program), 30000, 4096 * 4096 * 4, new AbortController().signal, 128 * 1024 * 1024);
    transport.onEvent(event => events.push(event));
    try {
      await transport.opened();
      await transport.request({ ...rectangle, op: 'viewport', pixelSize: pixels, twipSize: 7680 });
      return transport;
    } catch (error) { await transport.close(); throw error; }
  };
  const capture = async (transport, label) => {
    const headers = JSON.parse((await transport.request({ ...rectangle, op: 'values', command: '.uno:ViewRowColumnHeaders' })).control.value);
    const heights = Object.fromEntries(routes.map(({ name, row }) => {
      const bottom = headers.rows.find(value => Number(value.text) === row)?.size;
      const top = headers.rows.find(value => Number(value.text) === row - 1)?.size;
      assert(Number.isFinite(bottom) && Number.isFinite(top), 'Row headers must cover every edited row');
      return [name, bottom - top];
    }));
    const frame = await transport.request({ ...rectangle, op: 'paint', pixelWidth: pixels, pixelHeight: pixels });
    await writeFile(resolve(dir, label + '.png'), PNG.sync.write({ width: pixels, height: pixels, data: Buffer.from(frame.pixels) }));
    const record = { label, heights, headers, revision: frame.control.revision };
    stages.push(record); return record;
  };
  const check = (condition, reason, details) => { if (!condition) failures.push({ name, reason, ...details }); };
  const transport = await open(input, 'profile');
  let committed;
  try {
    const before = await capture(transport, 'before');
    for (const route of routes) {
      await transport.request({ op: 'command', command: '.uno:GoToCell', arguments: JSON.stringify({ ToPoint: { type: 'string', value: `A${route.row}` } }) });
      await transport.request({ op: 'composition', type: 0, text: route.text });
      if (route.name === 'ime') await transport.request({ op: 'composition', type: 0, text: route.text });
      await transport.request({ op: 'composition', type: 2, text: '' });
      await transport.request({ op: 'key', type: 0, character: 0, key: 1280 });
      const after = await capture(transport, 'committed-' + route.name);
      check(manual ? after.heights[route.name] === before.heights[route.name]
        : after.heights[route.name] >= before.heights[route.name] + 8 * scale,
      manual ? 'Explicit row height changed' : 'Automatic row retained its empty-cell height', { route: route.name, before: before.heights, after: after.heights });
    }
    committed = await capture(transport, 'committed');
    const saved = resolve(dir, 'saved.xlsx');
    await transport.request({ op: 'save', path: saved, url: pathToFileURL(saved).href, format: 'xlsx' });
    const exported = unzipSync(await readFile(saved));
    const exportedXml = Object.entries(exported).filter(([path]) => path.endsWith('.xml')).map(([, bytes]) => strFromU8(bytes)).join('\n');
    for (const route of routes) check(exportedXml.includes(route.name === 'formula' ? '1+2' : route.text),
      'Export omitted committed input', { route: route.name });
    const afterSave = await capture(transport, 'after-save');
    check(JSON.stringify(afterSave.heights) === JSON.stringify(committed.heights), 'Saving changed live row heights', {});
  } finally { await transport.close(); }
  const reopened = await open(resolve(dir, 'saved.xlsx'), 'reopened-profile');
  try {
    const after = await capture(reopened, 'reopened');
    for (const route of routes) check(Math.abs(after.heights[route.name] - committed.heights[route.name]) <= 2,
      'Reopening changed committed row height', { route: route.name, before: committed.heights, after: after.heights });
  } finally { await reopened.close(); }
  const result = { name, backend, manual, scale, stages, events };
  results.push(result);
  await writeFile(resolve(dir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(name);
}
await writeFile(resolve(output, 'results.json'), JSON.stringify({ platform: manifest.platform,
  engineSha256: digest(await readFile(resolve(runtime, manifest.engine.executable))), font: { path: font, sha256: digest(await readFile(font)) },
  observation: 'Public paintTile CPU output observes the same committed native document; production shared output is unchanged.', results, failures }, null, 2) + '\n');
console.log(output);
assert.equal(failures.length, 0, JSON.stringify(failures));
