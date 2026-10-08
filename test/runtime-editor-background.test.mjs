/** Background slide rendering must leave the user's active part and selection intact. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');

/** @returns Three independently colored slides with the same selectable text box. */
export function backgroundSlides() {
  const files = unzipSync(readFileSync(new URL('./fixtures/one-slide.pptx', import.meta.url)));
  const slide = strFromU8(files['ppt/slides/slide1.xml']);
  for (const [index, color] of ['FF0000', '00FF00', '0000FF'].entries()) {
    const page = index + 1;
    files[`ppt/slides/slide${page}.xml`] = strToU8(slide.replace('</p:spPr>', `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill></p:spPr>`));
    if (page === 1) continue;
    files['ppt/presentation.xml'] = strToU8(strFromU8(files['ppt/presentation.xml']).replace('</p:sldIdLst>', `<p:sldId id="${255 + page}" r:id="rId${page}"/></p:sldIdLst>`));
    files['ppt/_rels/presentation.xml.rels'] = strToU8(strFromU8(files['ppt/_rels/presentation.xml.rels']).replace('</Relationships>', `<Relationship Id="rId${page}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${page}.xml"/></Relationships>`));
    files['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml']).replace('</Types>', `<Override PartName="/ppt/slides/slide${page}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`));
  }
  return zipSync(files);
}

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
test('rendering background slides preserves the active read-only view and selected objects', {
  skip: !entry || !['darwin', 'win32'].includes(process.platform), timeout: 120000,
}, async () => {
  const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
  const stages = [];
  const document = await openDocument({ onProgress: stage => stages.push(stage), bytes: backgroundSlides(), format: 'pptx', renderBackend: process.env.LIBREOFFICE_EDITOR_RENDER_BACKEND ?? 'auto' });
  const events = [];
  const unsubscribe = document.onEvent(event => events.push(event));
  try {
    assert.deepEqual(stages, ['fonts', 'engine', 'document']);
    const geometry = await document.setPart(1);
    const rectangle = { x: 0, y: 0, width: geometry.width, height: geometry.height };
    await document.dispatch('SelectAll');
    const selected = events.filter(event => event.kind === 'callback' && event.type === 6).at(-1)?.payload;
    assert.ok(selected && selected !== 'EMPTY', 'Fixture must have selected objects before prefetch');
    const selection = await document.getSelection('text/html');
    const before = await document.render(rectangle, 480, 360);
    const revision = document.revision;
    events.length = 0;
    const red = await document.render({ ...rectangle, part: 0 }, 480, 360);
    const blue = await document.render({ ...rectangle, part: 2 }, 480, 360);
    assert.notDeepEqual(red.pixels, blue.pixels, 'Background part must select the requested slide');
    assert.equal((await document.getInfo()).part, 1);
    assert.equal(await document.getSelection('text/html'), selection);
    assert.equal(document.revision, revision);
    assert.deepEqual((await document.render(rectangle, 480, 360)).pixels, before.pixels);
    for (const event of events.filter(event => event.kind === 'callback' && event.type === 6))
      assert.equal(event.payload, selected, 'Background view must not clear or replace the primary selection');
    await assert.rejects(document.render({ ...rectangle, part: 999 }, 480, 360));
    assert.equal((await document.getInfo()).part, 1);
    await assert.rejects(document.dispatch('Delete'), /read-only/);
    for (const part of [2, 0, 1]) {
      await document.setPart(part);
      await document.setViewport({ ...rectangle, pixelSize: 256, twipSize: 3840 });
      await document.dispatch('SelectAll');
      assert.equal((await document.getInfo()).part, part);
      const activeSelection = events.filter(event => event.kind === 'callback' && event.type === 6).at(-1)?.payload;
      assert.ok(activeSelection && activeSelection !== 'EMPTY');
      assert.equal(document.revision, revision);
    }
  } finally { unsubscribe(); await document.close(); }
});
