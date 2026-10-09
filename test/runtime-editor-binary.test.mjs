import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { documentFixture } from './runtime-fixture.mjs';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
const native = process.platform === 'win32' || process.platform === 'darwin';
const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');

test('native editor startup errors emit only loading progress and report diagnostics on stderr', { skip: !entry || !native, timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'editor-startup-error-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = join(root, 'profile');
  await mkdir(profile);
  const directory = fileURLToPath(new URL(`../packages/${process.platform}-${process.arch}/`, import.meta.url));
  const manifest = JSON.parse(await readFile(join(directory, 'prebuilds.json'), 'utf8'));
  const env = { HOME: profile, USERPROFILE: profile, TMP: profile, TEMP: profile, TMPDIR: profile };
  for (const key of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const result = spawnSync(join(directory, manifest.engine.executable), [
    '--operation', 'edit', '--program-directory', join(directory, manifest.engine.programDirectory),
    '--input-path', join(root, 'missing.docx'), '--scratch-directory', root,
    '--profile-directory', profile, '--writable', 'true',
    '--max-output-bytes', '1048576', '--max-image-resolution', '144',
  ], { env, input: '', encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  const frames = Buffer.from(result.stdout);
  let offset = 0;
  while (offset < frames.length) {
    assert.ok(offset + 8 <= frames.length, 'Startup progress must have a complete frame header');
    const jsonBytes = frames.readUInt32BE(offset), pixelBytes = frames.readUInt32BE(offset + 4);
    assert.equal(pixelBytes, 0, 'Failed startup must not emit document pixels');
    const end = offset + 8 + jsonBytes;
    assert.ok(end <= frames.length, 'Startup progress must have complete JSON');
    const frame = JSON.parse(frames.subarray(offset + 8, end).toString('utf8'));
    assert.equal(frame.kind, 'loading', 'Failed startup must not admit an editable document');
    offset = end;
  }
  const failure = JSON.parse(result.stderr.trim().split('\n').at(-1));
  assert.equal(failure.ok, false);
  assert.equal(failure.code, 'failed');
  assert.match(failure.error, /missing\.docx/);
});

test('native editor preserves LF, CR and EOF-valued pixel channels across consecutive replies', { skip: !entry || !native, timeout: 120_000 }, async () => {
  const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
  const files = unzipSync(documentFixture('Binary pixel transport'));
  files['word/document.xml'] = strToU8(strFromU8(files['word/document.xml']).replace('<w:p>',
    '<w:p><w:pPr><w:shd w:val="clear" w:fill="0A0D1A"/></w:pPr>'));
  const document = await openDocument({ bytes: zipSync(files), format: 'docx' });
  try {
    const initial = await document.getInfo();
    const area = { x: 0, y: 0, width: 12240, height: 15840 };
    const first = await document.render(area, 816, 1056);
    let colored = 0;
    for (let offset = 0; offset < first.pixels.length; offset += 4) {
      if (first.pixels[offset] === 10 && first.pixels[offset + 1] === 13
        && first.pixels[offset + 2] === 26 && first.pixels[offset + 3] === 255) colored++;
    }
    assert.ok(colored > 100, 'The shaded paragraph must retain its exact RGB channels');
    assert.deepEqual(await document.getInfo(), initial);
    const second = await document.render(area, 816, 1056);
    assert.deepEqual(second.pixels, first.pixels);
    assert.deepEqual(await document.getInfo(), initial);
  } finally { await document.close(); }
});
