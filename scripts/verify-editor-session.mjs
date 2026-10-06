/** Exercise the built editor API and retain native round-trip samples; no Electron or GPU timing is included. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isMain } from './platform-matrix.mjs';
import { assessDocumentPixels } from './verify-native-editing.mjs';
import { documentFixture } from '../test/runtime-fixture.mjs';
import { slideshowFixture } from '../test/native-editor-fixtures.mjs';

/** Summarize retained samples with nearest-rank percentiles. */
export function summarize(samples) {
  assert.ok(samples.length > 0 && samples.every(sample => Number.isFinite(sample) && sample >= 0));
  const sorted = [...samples].sort((left, right) => left - right);
  const percentile = fraction => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return { count: samples.length, minMs: sorted[0], p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    maxMs: sorted.at(-1), meanMs: samples.reduce((sum, sample) => sum + sample, 0) / samples.length };
}

function shapePixel(frame) {
  const offset = (Math.floor(frame.height / 4) * frame.width + Math.floor(frame.width / 2)) * 4;
  return [...frame.pixels.subarray(offset, offset + 4)];
}

async function main() {
  assert.ok(process.argv.length >= 3 && process.argv.length <= 4,
    'Usage: node scripts/verify-editor-session.mjs <output-parent> [sample-count=30]');
  const sampleCount = Number(process.argv[3] ?? 30);
  assert.ok(Number.isSafeInteger(sampleCount) && sampleCount >= 10 && sampleCount <= 1000);
  const { openDocument } = await import('../packages/entry/lib/editor.js');
  const parent = resolve(process.argv[2]);
  await mkdir(parent, { recursive: true });
  const output = await mkdtemp(join(parent, 'editor-session-'));
  const manifest = JSON.parse(await readFile(new URL(`../packages/${process.platform}-${process.arch}/prebuilds.json`, import.meta.url), 'utf8'));
  const report = {
    platform: `${process.platform}-${process.arch}`, osRelease: release(), node: process.version,
    cpu: cpus()[0].model, logicalCpus: cpus().length, totalMemoryBytes: totalmem(),
    sourceRevision: manifest.source.revision, workerHash: manifest.files[manifest.engine.executable],
    adapterHash: createHash('sha256').update(await readFile(new URL('../packages/entry/lib/editor.js', import.meta.url))).digest('hex'),
    method: 'Serial warm API calls, 3 warmups then retained samples per case; durations include native paint/readback, stdio transfer, framing and pixel validation.',
    exclusions: ['Electron IPC/WebSocket', 'GPU upload/compositing', 'input-to-photon latency', 'cold-cache engine startup', 'complex customer documents', 'other platforms'],
    checks: {}, measurements: [],
  };
  const open = async (format, bytes) => {
    const started = performance.now();
    const document = await openDocument({ format, bytes, options: { fontMetadataCacheDirectory: false } });
    report.measurements.push({ name: `${format}-open`, durationMs: performance.now() - started, inputBytes: bytes.length });
    return document;
  };
  const measure = async (name, dimensions, operation) => {
    for (let index = 0; index < 3; index++) await operation(index);
    const samples = [];
    for (let index = 0; index < sampleCount; index++) {
      const started = performance.now();
      const frame = await operation(index + 3);
      samples.push(performance.now() - started);
      assert.equal(frame.pixels.length, frame.width * frame.height * 4);
    }
    const result = { name, ...dimensions, ...summarize(samples), samplesMs: samples };
    report.measurements.push(result);
    console.log(JSON.stringify({ ...result, samplesMs: undefined }));
  };
  try {
    const document = await open('docx', documentFixture('Native tile scrolling latency. 中文分页与缩放测试。 '.repeat(400)));
    try {
      await document.setViewport({ x: 0, y: 0, width: 1920 * 15, height: 1080 * 15, pixelSize: 1, twipSize: 15 });
      const first = await document.render({ x: 0, y: 0, width: 7680, height: 7680 }, 512, 512);
      assessDocumentPixels(first.pixels, first.width, first.height);
      await writeFile(join(output, 'document-first-tile.rgba'), first.pixels);
      const pageGeometry = await document.getInfo();
      for (const [width, zoom, x] of [[400, 1, 0], [800, 2, 3000], [1200, 0.5, 0]]) {
        await document.setViewport({ x, y: 0, width: Math.round(width * 15 / zoom), height: Math.round(600 * 15 / zoom),
          pixelSize: Math.round(256 * zoom), twipSize: 3840 });
        const frame = await document.render({ x: 0, y: 0, width: 7680, height: 7680 }, 512, 512);
        assert.deepEqual(await document.getInfo(), pageGeometry, 'Viewport changes altered page geometry');
        assert.deepEqual(frame.pixels, first.pixels, 'Viewport changes altered page text layout');
      }
      report.checks.fixedPageLayout = true;
      const whole = await document.render({ x: 0, y: 0, width: 15360, height: 15360 }, 1024, 1024);
      const mosaic = new Uint8Array(whole.pixels.length);
      for (let row = 0; row < 2; row++) for (let column = 0; column < 2; column++) {
        const tile = await document.render({ x: column * 7680, y: row * 7680, width: 7680, height: 7680 }, 512, 512);
        for (let y = 0; y < 512; y++) mosaic.set(tile.pixels.subarray(y * 512 * 4, (y + 1) * 512 * 4), ((row * 512 + y) * 1024 + column * 512) * 4);
      }
      await writeFile(join(output, 'document-whole.rgba'), whole.pixels);
      await writeFile(join(output, 'document-mosaic.rgba'), mosaic);
      assert.deepEqual(mosaic, whole.pixels, 'Tile origins and raster scale must match a whole-area render');
      report.checks.tileContinuity = true;
      const revision = document.revision;
      for (const key of [1024, 1025, 1026, 1027, 1028, 1029, 1030, 1031, 1281, 1282])
        await document.input({ op: 'key', type: 0, character: 0, key });
      await assert.rejects(document.input({ op: 'key', type: 0, character: 65, key: 0 }), /read-only/);
      await assert.rejects(document.dispatch('Bold'), /read-only/);
      await assert.rejects(document.exportSnapshot(), /read-only/);
      assert.equal(document.revision, revision);
      report.checks.documentPixels = true;
      report.checks.readonlyNavigation = true;
      report.checks.readonlyMutationDenied = true;
      for (const dpr of [1, 2]) {
        await measure(`docx-scroll-tile-dpr${dpr}`, { width: 512 * dpr, height: 512 * dpr, dpr }, index =>
          document.render({ x: 0, y: (index % 8) * 3840, width: 7680, height: 7680 }, 512 * dpr, 512 * dpr));
        await measure(`docx-full-frame-dpr${dpr}`, { width: 1920 * dpr, height: 1080 * dpr, dpr }, index =>
          document.render({ x: 0, y: (index % 8) * 3840, width: 1920 * 15, height: 1080 * 15 }, 1920 * dpr, 1080 * dpr));
      }
    } finally { await document.close(); }

    const sheet = await open('xlsx', await readFile(new URL('../test/fixtures/one-sheet.xlsx', import.meta.url)));
    try {
      const area = { x: 0, y: 0, width: 15360, height: 9000 };
      await sheet.setViewport({ ...area, pixelSize: 1, twipSize: 15 });
      const headers = JSON.parse(await sheet.getValues('ViewRowColumnHeaders', area));
      assert.equal(headers.commandName, '.uno:ViewRowColumnHeaders');
      for (const entries of [headers.rows, headers.columns]) {
        assert.ok(entries.length > 1);
        assert.ok(entries.every((entry, index) => index === 0 || entry.size > entries[index - 1].size));
      }
      assert.equal(headers.rows[1].text, '1');
      assert.equal(headers.columns[1].text, 'A');
      await writeFile(join(output, 'calc-headers.json'), `${JSON.stringify(headers, null, 2)}\n`);
      report.checks.calcAreaHeaders = { rows: headers.rows.length - 1, columns: headers.columns.length - 1 };
      for (const dpr of [1, 2]) {
        const frame = await sheet.render({ x: 0, y: 0, width: 7680, height: 7680 }, 512 * dpr, 512 * dpr);
        assessDocumentPixels(frame.pixels, frame.width, frame.height);
        await writeFile(join(output, `calc-tile-dpr${dpr}.rgba`), frame.pixels);
      }
      report.checks.calcCellPixels = true;
    } finally { await sheet.close(); }

    const slides = await open('pptx', slideshowFixture());
    try {
      await slides.presentation({ action: 'start', part: 0, pixelWidth: 640, pixelHeight: 360 });
      const before = await slides.presentationFrame();
      assert.ok(shapePixel(before).slice(0, 3).every(channel => channel > 240));
      await slides.presentation({ action: 'next' });
      const deadline = performance.now() + 5000;
      let intermediate;
      do {
        const frame = await slides.presentationFrame();
        const pixel = shapePixel(frame);
        if (pixel[0] >= 60 && pixel[0] <= 200) { intermediate = frame; break; }
        await delay(10);
      } while (performance.now() < deadline);
      assert.ok(intermediate, 'Fade did not produce an intermediate frame');
      await slides.presentation({ action: 'pause', paused: true });
      const paused = await slides.presentationFrame();
      await slides.presentation({ action: 'resize', pixelWidth: 1280, pixelHeight: 720 });
      const resized = await slides.presentationFrame();
      assert.equal(resized.width, 1280); assert.equal(resized.height, 720);
      const priorPixel = shapePixel(paused), resizedPixel = shapePixel(resized);
      assert.ok(Math.abs(priorPixel[0] - resizedPixel[0]) <= 8 && resizedPixel[2] > 240,
        `Resizing lost the paused fade: ${priorPixel} -> ${resizedPixel}`);
      await writeFile(join(output, 'slideshow-paused-resized.rgba'), resized.pixels);
      await slides.presentation({ action: 'pause', paused: false });
      await slides.presentation({ action: 'resize', pixelWidth: 960, pixelHeight: 540 });
      const activeResize = await slides.presentationFrame();
      const activePixel = shapePixel(activeResize);
      assert.equal(activeResize.width, 960); assert.equal(activeResize.height, 540);
      assert.ok(activePixel[0] <= resizedPixel[0] + 8 && activePixel[2] > 240,
        `Resizing restarted the running fade: ${resizedPixel} -> ${activePixel}`);
      let endpoint;
      while (performance.now() < deadline) {
        endpoint = await slides.presentationFrame();
        if (shapePixel(endpoint)[0] < 20) break;
        await delay(10);
      }
      assert.ok(endpoint && shapePixel(endpoint)[0] < 20 && shapePixel(endpoint)[2] > 240, 'Fade did not finish after resize');
      report.checks.slideshowResize = { priorPixel, resizedPixel, activePixel, endpoint: shapePixel(endpoint) };
      await slides.presentation({ action: 'pause', paused: true });
      for (const dpr of [1, 2]) {
        await slides.presentation({ action: 'resize', pixelWidth: 1920 * dpr, pixelHeight: 1080 * dpr });
        await measure(`slideshow-full-frame-dpr${dpr}`, { width: 1920 * dpr, height: 1080 * dpr, dpr }, () => slides.presentationFrame());
      }
      await slides.presentation({ action: 'stop' });
      const restored = await slides.render({ x: 0, y: 0, width: slides.initialInfo.width, height: slides.initialInfo.height }, 640, 360);
      assert.ok(shapePixel(restored)[2] > 240 && shapePixel(restored)[0] < 20);
      report.checks.slideshowStopRestoresDocument = true;
    } finally { await slides.close(); }
  } catch (error) {
    report.error = String(error);
    process.exitCode = 1;
  }
  await writeFile(join(output, 'results.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ output, checks: report.checks, error: report.error }));
}

if (isMain(import.meta.url)) await main();
