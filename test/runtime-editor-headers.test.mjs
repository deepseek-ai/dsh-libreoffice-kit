import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
const native = process.platform === 'win32' || process.platform === 'darwin';
const { unzipSync, zipSync, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');

test('Calc headers cover the scrolled viewport in client pixels at every zoom', { skip: !entry || !native, timeout: 120_000 }, async () => {
  const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
  const files = unzipSync(await readFile(new URL('./fixtures/one-sheet.xlsx', import.meta.url)));
  const rows = Array.from({ length: 160 }, (_, index) => `<row r="${index + 1}" ht="15" customHeight="1"><c r="A${index + 1}" t="inlineStr"><is><t>Row ${index + 1}</t></is></c></row>`).join('');
  files['xl/worksheets/sheet1.xml'] = strToU8(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`);
  const document = await openDocument({ bytes: zipSync(files), format: 'xlsx' });
  try {
    for (const pixelSize of [256, 184, 384]) {
      const zoom = pixelSize / 256;
      for (const offset of [0, 9000, 18000, 9000, 0]) {
        const view = { x: offset, y: offset, width: 6000, height: 6000, pixelSize, twipSize: 3840 };
        await document.setViewport(view);
        const headers = JSON.parse(await document.getValues('ViewRowColumnHeaders', view));
        for (const axis of ['rows', 'columns']) {
          const boundaries = headers[axis];
          assert.ok(boundaries.length > 2);
          assert.ok(boundaries[0].size <= offset * zoom / 15, `${axis} start after the visible viewport at ${zoom}x, offset ${offset}`);
          assert.ok(boundaries.at(-1).size >= (offset + 6000) * zoom / 15, `${axis} end before the visible viewport`);
        }
        const visibleRows = headers.rows.slice(1);
        for (let index = 1; index < visibleRows.length; index++) {
          assert.equal(visibleRows[index].size - visibleRows[index - 1].size, Math.floor(20 * zoom), '15-point rows use client pixels independently of display DPI');
        }
      }
    }
  } finally { await document.close(); }
});
