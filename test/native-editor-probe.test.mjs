import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessEditorRecords, assessSlideshowFrames, assessDocumentPixels } from '../scripts/verify-native-editing.mjs';
import { summarize } from '../scripts/verify-editor-session.mjs';

const edited = format => [
  { ok: true, kind: 'editing', format, callbacks: 5, invalidations: 2 },
  { ok: true, kind: 'reopened', format },
];
const layout = (name, width, documentWidth, documentHeight) => ({
  ok: true, kind: 'layout', layout: name, viewportWidth: width, documentWidth, documentHeight,
});

test('editing evidence requires reopen and invalidation callbacks', () => {
  assert.deepEqual(assessEditorRecords('xlsx', edited('xlsx')), { editing: true, reopened: true });
  assert.throws(() => assessEditorRecords('xlsx', edited('xlsx').slice(0, 1)), /not reopened/);
  assert.throws(() => assessEditorRecords('pptx', edited('xlsx')), /callbacks missing/);
  const silent = edited('docx');
  silent[0].invalidations = 0;
  assert.throws(() => assessEditorRecords('docx', silent), /callbacks missing/);
  assert.throws(() => assessEditorRecords('xlsx', [...edited('xlsx'), { ok: false }]), /reported failure/);
});

test('Word pages preserve their layout when the viewport width changes', () => {
  const records = [...edited('docx'), ...[400, 800, 1200].map(width => layout('print', width, 12000, 64000))];
  assert.deepEqual(assessEditorRecords('docx', records), { editing: true, reopened: true, pageLayout: true });
  const changed = records.map(record => record.viewportWidth === 400 ? { ...record, documentHeight: 20000 } : record);
  assert.throws(() => assessEditorRecords('docx', changed), /changed page layout/);
  assert.throws(() => assessEditorRecords('docx', records.filter(record => record.viewportWidth !== 400)), /observations missing/);
});

test('slideshow evidence rejects blank frames and static endpoint substitution', () => {
  const pixel = red => new Uint8Array([red, red, 255, 255]);
  const fade = [pixel(255), pixel(230), pixel(128), pixel(0)];
  assert.equal(assessSlideshowFrames(fade, 1, 1).animation, true);
  assert.throws(() => assessSlideshowFrames([pixel(255), pixel(255), pixel(255), pixel(255)], 1, 1), /endpoint/);
  assert.throws(() => assessSlideshowFrames([pixel(255), pixel(0), pixel(0), pixel(0)], 1, 1), /intermediate/);
  assert.throws(() => assessSlideshowFrames([pixel(0), ...fade.slice(1)], 1, 1), /before the click/);
  assert.throws(() => assessSlideshowFrames(fade.slice(0, 3), 1, 1), /four timed frames/);
  assert.throws(() => assessSlideshowFrames(fade, 2, 1), /byte length/);
});

test('document pixels reject transparent buffers and blank pages', () => {
  assert.throws(() => assessDocumentPixels(new Uint8Array(400), 10, 10), /visible text/);
  const white = new Uint8Array(400).fill(255);
  assert.throws(() => assessDocumentPixels(white, 10, 10), /visible text/);
  for (let index = 0; index < 80; index += 4) white.fill(0, index, index + 3);
  assessDocumentPixels(white, 10, 10);
});

test('document pixels reject a one-pixel native device padded with opaque black', () => {
  const bytes = new Uint8Array(512 * 512 * 4);
  for (let offset = 3; offset < bytes.length; offset += 4) bytes[offset] = 255;
  bytes.fill(255, 0, 4);
  assert.throws(() => assessDocumentPixels(bytes, 512, 512), /visible text/);
});

test('native latency summaries preserve samples and use nearest-rank percentiles', () => {
  const samples = [30, 10, 40, 20];
  assert.deepEqual(summarize(samples), { count: 4, minMs: 10, p50Ms: 20, p95Ms: 40, maxMs: 40, meanMs: 25 });
  assert.deepEqual(samples, [30, 10, 40, 20]);
  assert.throws(() => summarize([]));
  assert.throws(() => summarize([10, NaN]));
});
