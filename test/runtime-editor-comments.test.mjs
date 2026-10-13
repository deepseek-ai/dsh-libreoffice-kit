/** Comments stay in snapshots while native views expose no annotation hit targets. */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import fc from 'fast-check';
import { commentFixture, savedComments } from './comment-fixture.mjs';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
const runs = Number(process.env.LIBREOFFICE_COMMENT_RUNS ?? 24);
const seed = Number(process.env.LIBREOFFICE_COMMENT_SEED ?? 52005374);
assert.ok(Number.isSafeInteger(runs) && runs > 0 && runs <= 10000, 'LIBREOFFICE_COMMENT_RUNS must be between 1 and 10000');
assert.ok(Number.isSafeInteger(seed), 'LIBREOFFICE_COMMENT_SEED must be an integer');

for (const format of ['docx', 'xlsx', 'pptx']) for (const writable of [false, true]) {
  test(`${format} ${writable ? 'editing' : 'read-only'} hides comments and survives input at annotation locations`, {
    skip: !entry || !['darwin', 'win32'].includes(process.platform), timeout: 180000,
  }, async t => {
    t.diagnostic(JSON.stringify({ format, writable, seed, randomGestures: runs }));
    const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
    const fixture = commentFixture(format);
    const options = { format, writable, renderBackend: process.env.LIBREOFFICE_EDITOR_RENDER_BACKEND ?? 'auto' };
    const baseline = await openDocument({ ...options, bytes: fixture.plain });
    let reference;
    let area;
    try {
      const info = await baseline.getInfo();
      area = { x: 0, y: 0, width: Math.min(info.width, 14400), height: Math.min(info.height, 14400) };
      reference = await baseline.render(area, 720, 720);
    } finally { await baseline.close(); }
    const document = await openDocument({ ...options, bytes: fixture.annotated });
    const failures = [];
    const unsubscribe = document.onEvent(event => { if (event.kind === 'failure') failures.push(event.error); });
    try {
      const info = await document.getInfo();
      assert.equal(Math.min(info.width, 14400), area.width, 'Hidden comments must not expand the document canvas');
      assert.equal(Math.min(info.height, 14400), area.height);
      const painted = await document.render(area, 720, 720);
      assert.equal(Buffer.compare(Buffer.from(painted.pixels), Buffer.from(reference.pixels)), 0,
        'Comment anchors, tags, indicators and balloons must not alter pixels');
      const revision = document.revision;
      const gestures = fc.sample(fc.record({ x: fc.integer({ min: 0, max: area.width - 1 }),
        y: fc.integer({ min: 0, max: area.height - 1 }), count: fc.constantFrom(1, 2),
        dx: fc.integer({ min: -480, max: 480 }), dy: fc.integer({ min: -480, max: 480 }),
        modifiers: fc.constantFrom(0, 4096, 8192) }), { seed, numRuns: runs });
      // Grid points cover former Writer margins, Calc corners and Impress annotation tags.
      for (let row = 0; row < 5; row++) for (let column = 0; column < 5; column++)
        gestures.push({ x: Math.round((column + 0.5) * area.width / 5), y: Math.round((row + 0.5) * area.height / 5), count: 1, dx: 0, dy: 0, modifiers: 0 });
      if (format === 'xlsx') gestures.push(
        { x: 10277, y: 2696, count: 2, dx: -318, dy: 378, modifiers: 8192 },
        { x: 11036, y: 2954, count: 2, dx: -36, dy: -185, modifiers: 8192 });
      if (format === 'pptx') for (const [x, y] of [[2900, 2800], [6500, 4700]])
        gestures.push({ x, y, count: 1, dx: 0, dy: 0, modifiers: 0 });
      for (const gesture of gestures) {
        const mouse = { op: 'mouse', x: gesture.x, y: gesture.y, count: gesture.count, buttons: 1, modifiers: gesture.modifiers };
        await document.input({ ...mouse, type: 0 });
        const end = { ...mouse, x: Math.max(0, Math.min(area.width - 1, gesture.x + gesture.dx)),
          y: Math.max(0, Math.min(area.height - 1, gesture.y + gesture.dy)) };
        await document.input({ ...end, type: 2 });
        await document.input({ ...end, type: 1 });
        await document.getSelection('text/plain;charset=utf-8');
        for (const type of [0, 1]) await document.input({ op: 'key', type, key: 1281 | gesture.modifiers, character: 0 });
        await document.getInfo();
      }
      assert.deepEqual(failures, []);
      if (!writable) assert.equal(document.revision, revision, 'Read-only annotation-area mouse input must not change document contents');
      assert.equal((await document.render(area, 720, 720)).pixels.length, reference.pixels.length);
      if (format === 'pptx') {
        for (let iteration = 0; iteration < 3; iteration++) {
          await document.presentation({ action: 'start', pixelWidth: 480, pixelHeight: 320, part: 0 });
          assert.equal((await document.presentationFrame()).pixels.length, 480 * 320 * 4);
          await document.presentation({ action: 'stop' });
        }
      }
      if (writable) {
        const snapshot = await document.exportSnapshot();
        const comments = savedComments(snapshot.bytes);
        for (const text of [...fixture.texts, fixture.author]) assert.ok(comments.includes(text), `Snapshot lost comment data: ${text}`);
        if (format === 'docx') assert.match(comments, /paraIdParent=/, 'Snapshot must preserve the reply link');
        const reopened = await openDocument({ ...options, bytes: snapshot.bytes });
        try { assert.equal((await reopened.render(area, 720, 720)).pixels.length, reference.pixels.length); }
        finally { await reopened.close(); }
      } else await assert.rejects(document.exportSnapshot(), /read-only/);
      t.diagnostic(JSON.stringify({ format, writable, seed, gestures: gestures.length, revision, renderBackend: document.initialInfo.renderBackend }));
    } finally { unsubscribe(); await document.close(); }
  });
}
