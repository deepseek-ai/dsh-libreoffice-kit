/** Real installed CLI fuzzing; engines are supplied by release qualification. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PNG } from 'pngjs';
import { assertSheetOrientation, runCliFuzz, runInstalledCliFuzz } from './runtime-cli-fuzz.mjs';
const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
test('sheet pixel checks reject reversed columns and mirrored text independently', () => {
  const fixture = (rtl, mirrored) => {
    const png = new PNG({ width: 120, height: 40 });
    for (let y = 0; y < 40; y++) for (let x = 0; x < 120; x++) {
      const red = (x < 60) !== rtl;
      const local = x % 60, glyphX = mirrored ? 59 - local : local;
      const ink = y >= 8 && y < 32 && glyphX >= 15 && (glyphX < 19 || y < 12 && glyphX < 31 || y >= 18 && y < 22 && glyphX < 27);
      png.data.set(ink ? [0, 0, 0, 255] : red ? [215, 48, 39, 255] : [35, 111, 194, 255], (y * 120 + x) * 4);
    }
    return PNG.sync.write(png);
  };
  for (const rtl of [false, true]) {
    assert.doesNotThrow(() => assertSheetOrientation(fixture(rtl, false), rtl));
    assert.throws(() => assertSheetOrientation(fixture(!rtl, false), rtl), /visual direction/);
    assert.throws(() => assertSheetOrientation(fixture(rtl, true), rtl), /glyph is horizontally mirrored/);
  }
});
test('installed CLI accepts a seeded Office corpus and contains rejected operations', { skip: !entry, timeout: 900_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kit-cli-fuzz-'));
  try {
    const result = await runInstalledCliFuzz(join(dirname(entry), 'cli.js'), root,
      process.env.LIBREOFFICE_RUNTIME_EXPECT_BACKEND, Number(process.env.LIBREOFFICE_FUZZ_SEEDS ?? '2'));
    console.log(JSON.stringify(result));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CLI qualification stops before document operations when the host loads another version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kit-cli-version-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  await assert.rejects(runCliFuzz({ directory: root, seeds: 2, backend: 'native', version: '0.1.5',
    execute: async () => {
      calls++;
      return { code: 0, timedOut: false, stderr: '', stdout: JSON.stringify({ runtime: { backend: 'native', version: '0.1.4' } }) };
    },
  }), /CLI capabilities failed/);
  assert.equal(calls, 1);
});
