import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import fc from 'fast-check';
import { cellColors, columnName, geometryWorkbook } from './geometry-fixture.mjs';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
const native = process.platform === 'win32' || process.platform === 'darwin';
const runs = Number(process.env.LIBREOFFICE_GEOMETRY_RUNS ?? 32);
assert.ok(Number.isSafeInteger(runs) && runs > 0 && runs <= 10000, 'LIBREOFFICE_GEOMETRY_RUNS must be between 1 and 10000');
const dimensions = fc.record({
  rows: fc.array(fc.record({ height: fc.integer({ min: 9, max: 36 }), hidden: fc.boolean() }), { minLength: 40, maxLength: 80 }),
  columns: fc.array(fc.record({ width: fc.integer({ min: 6, max: 24 }), hidden: fc.boolean() }), { minLength: 12, maxLength: 24 }),
  pixelSize: fc.constantFrom(128, 184, 192, 256, 320, 384),
  x: fc.integer({ min: 0, max: 4500 }),
  y: fc.integer({ min: 0, max: 4500 }),
  width: fc.integer({ min: 120, max: 256 }),
  height: fc.integer({ min: 120, max: 256 }),
});

function cells(entries) {
  return entries.slice(1).map((entry, index) => ({ text: String(entry.text), start: entries[index].size, end: entry.size }));
}

function checkHeaders(headers, view, sample) {
  const scale = view.pixelSize / view.twipSize;
  for (const [axis, start, length] of [['rows', view.y, view.height], ['columns', view.x, view.width]]) {
    const boundaries = headers[axis];
    assert.ok(boundaries.length > 1, `${axis}: no visible boundaries`);
    assert.ok(boundaries[0].size <= start * scale, `${axis}: missing viewport start`);
    assert.ok(boundaries.at(-1).size >= (start + length) * scale, `${axis}: missing viewport end`);
    for (const cell of cells(boundaries)) {
      assert.ok(cell.end >= cell.start, `${axis}: descending boundaries`);
      const index = axis === 'rows' ? Number(cell.text) - 1 : sample.columns.findIndex((_, index) => columnName(index) === cell.text);
      const spec = sample[axis][index];
      if (!spec) continue;
      if (spec.hidden) assert.equal(cell.end, cell.start, `${axis}: hidden cell has a visible extent`);
      else if (axis === 'rows') assert.equal(cell.end - cell.start, Math.max(1, Math.floor(spec.height * 20 * scale)), 'Row height differs from OOXML points');
    }
  }
}

/** Check solid cell interiors; borders and antialiased text are deliberately absent from the oracle. */
function checkPixels(frame, headers, view, sample, ratio) {
  const scale = view.pixelSize / view.twipSize;
  const origin = { x: view.x * scale, y: view.y * scale };
  const visible = (entries, offset, extent) => cells(entries).flatMap(cell => {
    const start = Math.max(cell.start - offset, 0), end = Math.min(cell.end - offset, extent);
    return end - start >= 6 ? [{ ...cell, center: (start + end) / 2 }] : [];
  });
  const rows = visible(headers.rows, origin.y, frame.height);
  const columns = visible(headers.columns, origin.x, frame.width);
  let checked = 0;
  for (const row of rows) for (const column of columns) {
    const r = Number(row.text) - 1, c = sample.columns.findIndex((_, index) => columnName(index) === column.text);
    if (!sample.rows[r] || c < 0) continue;
    const offset = (Math.floor(row.center) * frame.width + Math.floor(column.center)) * 4;
    const color = cellColors[(r * 3 + c) % cellColors.length];
    const expected = [...Buffer.from(color, 'hex'), 255];
    assert.deepEqual([...frame.pixels.subarray(offset, offset + 4)], expected, `Cell ${column.text}${row.text} does not align with its headers at DPR ${ratio}`);
    checked++;
  }
  return checked;
}

test('generated Calc geometry preserves header coverage, cell pixels and scroll round trips', { skip: !entry || !native, timeout: Math.max(240_000, runs * 10_000) }, async () => {
  const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
  let checkedPixels = 0;
  const property = fc.asyncProperty(dimensions, async generated => {
    const sample = {
      ...generated,
      rows: generated.rows.map((row, index) => ({ ...row, hidden: index === 0 ? false : row.hidden })),
      columns: generated.columns.map((column, index) => ({ ...column, hidden: index === 0 ? false : column.hidden })),
    };
    const document = await openDocument({ bytes: geometryWorkbook(sample), format: 'xlsx' });
    try {
      const initial = new Map();
      for (const step of [0, 1, 2, 0]) {
        const zoom = step === 0 ? 256 : sample.pixelSize;
        const tileTwips = Math.round(sample.width * 3840 / zoom);
        for (const ratio of [1, 2]) {
          // Header rounding and tile rasterization must use the same physical pixel/twip ratio.
          const view = { x: step === 0 ? 0 : sample.x, y: step === 0 ? 0 : sample.y,
            width: tileTwips, height: Math.round((sample.height + (step === 2 ? 32 : 0)) * tileTwips / sample.width),
            pixelSize: sample.width * ratio, twipSize: tileTwips };
          await document.setViewport(view);
          const headers = JSON.parse(await document.getValues('ViewRowColumnHeaders', view));
          checkHeaders(headers, view, sample);
          if (step === 0) {
            // Calc may retain extra offscreen headers after scrolling; only visible cells are stable.
            const geometry = Object.fromEntries(['rows', 'columns'].map(axis => [axis, cells(headers[axis])
              .filter(cell => cell.end > 0 && cell.start < view[axis === 'rows' ? 'height' : 'width'] * view.pixelSize / view.twipSize)]));
            if (initial.has(ratio)) assert.deepEqual(geometry, initial.get(ratio), 'Scroll/zoom round trip changes header geometry');
            else initial.set(ratio, geometry);
          }
          const frame = await document.render({ ...view, height: tileTwips }, sample.width * ratio, sample.width * ratio);
          checkedPixels += checkPixels(frame, headers, view, sample, ratio);
        }
      }
    } finally { await document.close(); }
  });
  const result = await fc.check(property, { numRuns: runs,
    ...(process.env.LIBREOFFICE_GEOMETRY_SEED === undefined ? {} : { seed: Number(process.env.LIBREOFFICE_GEOMETRY_SEED) }),
    ...(process.env.LIBREOFFICE_GEOMETRY_PATH === undefined ? {} : { path: process.env.LIBREOFFICE_GEOMETRY_PATH }),
  });
  if (result.failed) {
    const root = resolve(process.env.LIBREOFFICE_GEOMETRY_ARTIFACTS ?? '.build/geometry-fuzz');
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, 'failure-'));
    const sample = result.counterexample?.[0];
    if (sample) {
      sample.rows[0].hidden = false;
      sample.columns[0].hidden = false;
      await writeFile(join(directory, 'minimal.xlsx'), geometryWorkbook(sample));
    }
    await writeFile(join(directory, 'replay.json'), JSON.stringify({ seed: result.seed, path: result.counterexamplePath,
      runs: result.numRuns, shrinks: result.numShrinks, platform: process.platform, arch: process.arch, sample,
      error: String(result.errorInstance?.stack ?? result.errorInstance) }, null, 2) + '\n');
    assert.fail(`Geometry fuzz failed: seed=${result.seed}, path=${result.counterexamplePath}; artifacts: ${directory}\n${String(result.errorInstance)}`);
  }
  assert.ok(checkedPixels > 0, 'No cell pixels were checked');
  console.log(JSON.stringify({ seed: result.seed, runs: result.numRuns, checkedPixels }));
});
