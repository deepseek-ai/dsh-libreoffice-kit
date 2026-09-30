import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { textLayoutPresentation } from './text-layout-fixture.mjs';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
const native = process.platform === 'win32' || process.platform === 'darwin';

function inkBounds(frame, region, scale) {
  const bounds = [frame.width, frame.height, -1, -1];
  const firstLine = [frame.width, frame.height, -1, -1];
  for (let y = Math.ceil(region.y * scale / 15) + 1; y < Math.floor((region.y + region.height) * scale / 15) - 1; y++) {
    for (let x = Math.ceil(region.x * scale / 15) + 1; x < Math.floor((region.x + region.width) * scale / 15) - 1; x++) {
      const offset = (y * frame.width + x) * 4;
      if (frame.pixels[offset] < 100 && frame.pixels[offset + 1] < 100 && frame.pixels[offset + 2] < 100) {
        bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
        bounds[2] = Math.max(bounds[2], x); bounds[3] = Math.max(bounds[3], y);
        if (firstLine[3] === -1 || y <= firstLine[3] + 1) {
          firstLine[0] = Math.min(firstLine[0], x); firstLine[1] = Math.min(firstLine[1], y);
          firstLine[2] = Math.max(firstLine[2], x); firstLine[3] = y;
        }
      }
    }
  }
  assert.ok(bounds[2] >= bounds[0], `${region.name}: no text was rendered`);
  return { bounds, firstLine };
}

for (const writable of [false, true]) for (const variant of ['cells', 'merged', 'multiline', 'shape']) {
  test(`Impress ${variant} preserves text placement during selection (writable=${writable})`, { skip: !entry || !native, timeout: 180_000 }, async () => {
    const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
    const fixture = textLayoutPresentation({ merged: variant === 'merged', multiline: variant === 'multiline', shape: variant === 'shape' ? 'roundRect' : 'rect' });
    const doc = await openDocument({ bytes: fixture.bytes, format: 'pptx', writable });
    let cursor = 'default';
    doc.onEvent(event => { if (event.kind === 'callback' && event.type === 18) cursor = event.payload; });
    const rect = { x: 0, y: 0, width: 14400, height: 10800 };
    try {
      for (const scale of [.5, 1, 2]) {
        await doc.setViewport({ ...rect, pixelSize: 512, twipSize: 7680 / scale });
        const render = () => doc.render(rect, 960 * scale, 720 * scale);
        const baseline = await render();
        if (variant === 'merged') {
          for (const [x, y] of [[4800, 4200], [10700, 7200]]) {
            for (const [px, py] of [[300, 300], [x, y]]) await doc.input({ op: 'mouse', type: 2, x: px, y: py, count: 1, buttons: 0, modifiers: 0 });
            assert.ok(!cursor.endsWith('-resize'), `Merged interior ${x},${y} exposes ${cursor} at zoom ${scale}`);
          }
        }
        for (const region of fixture.regions) {
          const { bounds: before, firstLine } = inkBounds(baseline, region, scale);
          const x = Math.round((firstLine[0] + Math.min(2 * scale, firstLine[2] - firstLine[0])) * 15 / scale);
          const y = Math.round((firstLine[1] + firstLine[3]) / 2 * 15 / scale);
          const click = async count => {
            for (const type of [0, 1]) await doc.input({ op: 'mouse', type, x, y, count, buttons: 1, modifiers: 0 });
          };
          await click(1);
          const { bounds: during } = inkBounds(await render(), region, scale);
          // Tiled painting and the live text view can round a glyph edge to adjacent pixels.
          for (let i = 0; i < 4; i++) assert.ok(Math.abs(before[i] - during[i]) <= 1, `${region.name}, zoom ${scale}: ${before} became ${during}`);
          await click(3);
          const selected = await doc.getSelection('text/plain;charset=utf-8');
          assert.ok(selected.includes(region.name), `${region.name}, zoom ${scale}, point ${x},${y}: selected ${JSON.stringify(selected)}`);
          for (let i = 0; i < 2; i++) await doc.input({ op: 'key', type: 0, key: 1281, character: 0 });
          for (const type of [0, 1]) await doc.input({ op: 'mouse', type, x: 300, y: 300, count: 1, buttons: 1, modifiers: 0 });
          assert.deepEqual(inkBounds(await render(), region, scale).bounds, before, `${region.name}: leaving selection moved text`);
        }
      }
      assert.equal(doc.revision, 0);
    } finally { await doc.close(); }
  });
}
