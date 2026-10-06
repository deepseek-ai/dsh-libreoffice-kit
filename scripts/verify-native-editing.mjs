/** Run the private native editor probe; preserve pixels and reopen evidence for inspection. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain } from './platform-matrix.mjs';

/** Reject transparent or uniform editor tiles even when geometry and byte counts look valid. */
export function assessDocumentPixels(bytes, width, height) {
  assert.equal(bytes.length, width * height * 4, 'Document tile byte length differs from its dimensions');
  let opaque = 0, dark = 0, light = 0;
  for (let index = 0; index < bytes.length; index += 4) {
    if (bytes[index + 3] < 128) continue;
    opaque++;
    const luminance = bytes[index] + bytes[index + 1] + bytes[index + 2];
    if (luminance < 300) dark++;
    if (luminance > 600) light++;
  }
  assert.ok(opaque > width * height / 10 && dark > 10 && light > 10, 'Document tile has no visible text and page pixels');
}

/** A solid blue fade must produce an intermediate color, not only two static endpoints. */
export function assessSlideshowFrames(frames, width, height) {
  assert.equal(frames.length, 4, 'Slideshow: four timed frames are required');
  const offset = (Math.floor(height / 4) * width + Math.floor(width / 2)) * 4;
  const samples = frames.map(frame => {
    assert.equal(frame.length, width * height * 4, 'Slideshow: invalid frame byte length');
    return [...frame.subarray(offset, offset + 4)];
  });
  assert.ok(samples[0][0] > 240 && samples[0][1] > 240 && samples[0][2] > 240, 'Slideshow: entrance shape was visible before the click');
  assert.ok(samples[3][0] < 20 && samples[3][1] < 20 && samples[3][2] > 240, 'Slideshow: fade did not reach its blue endpoint');
  assert.ok(samples[2][0] > 20 && samples[2][0] < 235 && samples[2][2] > 240, 'Slideshow: intermediate animation frame missing');
  return { animation: true, samples };
}

/** Assess complete observations, rather than accepting process exit as editing evidence. */
export function assessEditorRecords(format, records) {
  const editing = records.find(record => record.kind === 'editing' && record.format === format);
  assert.ok(editing?.ok && editing.callbacks > 0 && editing.invalidations > 0, `${format}: editing callbacks missing`);
  assert.ok(records.some(record => record.kind === 'reopened' && record.ok && record.format === format), `${format}: saved document was not reopened`);
  assert.ok(records.every(record => record.ok === true), `${format}: helper reported failure`);
  if (format !== 'docx') return { editing: true, reopened: true };
  const layouts = records.filter(record => record.kind === 'layout');
  const pages = [400, 800, 1200].map(width => layouts.find(record => record.layout === 'print' && record.viewportWidth === width));
  assert.ok(pages.every(record => record && record.documentWidth > 0 && record.documentHeight > 0), 'Word: page layout observations missing');
  assert.ok(pages.every(record => record.documentWidth === pages[0].documentWidth && record.documentHeight === pages[0].documentHeight),
    'Word: resizing the viewport changed page layout');
  return { editing: true, reopened: true, pageLayout: true };
}

async function main() {
  assert.equal(process.argv.length, 4, 'Usage: node --import tsx scripts/verify-native-editing.mjs <native-package> <output-parent>');
  assert.ok(['darwin', 'win32'].includes(process.platform), 'This probe qualifies native desktop platforms only');
  const directory = resolve(process.argv[2]);
  const parent = resolve(process.argv[3]);
  const manifest = JSON.parse(readFileSync(join(directory, 'prebuilds.json'), 'utf8'));
  assert.equal(manifest.status, 'built', 'Build and stage the native engine before probing it');
  assert.equal(manifest.platform, `${process.platform}-${process.arch}`, 'Probe engine must match the host');
  const { verifyEnginePackage } = await import('./verify-artifacts.mjs');
  verifyEnginePackage(directory);
  const [{ resolveOptions }, { indexSystemFonts }, { nativeEnvironment, prepareNativeFontProfile },
    { documentFixture }, { encodePng }, { rgbaPixels }, { slideshowFixture }] = await Promise.all([
    import('../packages/entry/src/options.ts'), import('../packages/entry/src/fonts.ts'),
    import('../packages/entry/src/native.ts'), import('../test/runtime-fixture.mjs'),
    import('../packages/entry/src/png.ts'), import('../packages/entry/src/rendering.ts'), import('../test/native-editor-fixtures.mjs'),
  ]);
  const options = resolveOptions({ fontMetadataCacheDirectory: false });
  const faces = indexSystemFonts({ directories: options.fontDirectories, maxFiles: options.maxFontFiles, maxFileBytes: options.maxFontFileBytes });
  assert.ok(faces.length > 0, 'Editor verification requires installed fonts');
  const fonts = [...new Set(faces.filter(face => /Arial|Helvetica|PingFang|Microsoft YaHei|SimSun/.test(face.family)).map(face => face.path))];
  assert.ok(fonts.length > 0, 'Probe requires Arial, Helvetica or a supported CJK font');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const output = mkdtempSync(join(parent, 'native-editor-'));
  const results = [];
  for (const scenario of ['docx', 'xlsx', 'pptx', 'slideshow']) {
    const format = scenario === 'slideshow' ? 'pptx' : scenario;
    const scratch = join(output, scenario);
    const profile = join(scratch, 'profile');
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    await prepareNativeFontProfile(profile, []);
    const input = join(scratch, `input.${format}`);
    const bytes = scenario === 'slideshow' ? slideshowFixture() : format === 'docx'
      ? documentFixture('Responsive layout needs real line wrapping across several container widths. 中文连续排版测试。 '.repeat(160))
      : readFileSync(new URL(`../test/fixtures/${format === 'xlsx' ? 'one-sheet.xlsx' : 'one-slide.pptx'}`, import.meta.url));
    writeFileSync(input, bytes, { flag: 'wx' });
    const program = join(directory, manifest.engine.programDirectory);
    const started = performance.now();
    const child = spawnSync(join(directory, manifest.engine.executable), [
      '--operation', scenario === 'slideshow' ? 'probe-slideshow' : 'probe-editor', '--program-directory', program, '--input-path', input,
      '--scratch-directory', scratch, '--profile-directory', profile,
      '--max-output-bytes', '67108864', '--max-image-resolution', '144',
      ...fonts.flatMap(font => ['--font-file', font]),
    ], { env: nativeEnvironment(profile, program), encoding: 'utf8', windowsHide: true,
      timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
    writeFileSync(join(scratch, 'stdout.jsonl'), child.stdout ?? '');
    writeFileSync(join(scratch, 'stderr.log'), child.stderr ?? '');
    const result = { scenario, format, durationMs: performance.now() - started, exitCode: child.status, signal: child.signal };
    try {
      if (child.error) throw child.error;
      assert.equal(child.status, 0, `${format}: native probe failed; inspect ${scratch}`);
      const records = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      if (scenario === 'slideshow') {
        const record = records.find(record => record.ok && record.kind === 'slideshow-frames');
        assert.ok(record, 'Slideshow: frame output missing');
        const frames = Array.from({ length: 4 }, (_, index) => readFileSync(join(scratch, `frame-${index}.rgba`)));
        for (const [index, frame] of frames.entries())
          writeFileSync(join(scratch, `frame-${index}.png`), encodePng(record.width, record.height, new Uint8ClampedArray(frame)));
        Object.assign(result, assessSlideshowFrames(frames, record.width, record.height));
      } else Object.assign(result, assessEditorRecords(format, records));
      for (const record of records.filter(record => record.kind === 'layout')) {
        const name = `${record.layout}-${record.viewportWidth}`;
        const raw = readFileSync(join(scratch, `${name}.rgba`));
        assert.equal(raw.length, record.viewportWidth * 600 * 4);
        const rgba = rgbaPixels(raw, record.tileMode);
        assessDocumentPixels(rgba, record.viewportWidth, 600);
        writeFileSync(join(scratch, `${name}.png`), encodePng(record.viewportWidth, 600, rgba));
      }
    } catch (error) {
      result.error = String(error);
      process.exitCode = 1;
    }
    results.push(result);
    console.log(JSON.stringify(result));
  }
  writeFileSync(join(output, 'results.json'), `${JSON.stringify({ platform: manifest.platform,
    sourceRevision: manifest.source.revision, workerHash: manifest.files[manifest.engine.executable], results }, null, 2)}\n`);
  console.log(JSON.stringify({ output }));
}

if (isMain(import.meta.url)) await main();
