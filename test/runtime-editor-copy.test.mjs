/** Large formatted selections and Escape modifiers must leave native documents responsive. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { officeFuzzFixture } from './runtime-fixture.mjs';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
const native = ['win32', 'darwin'].includes(process.platform);
const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');

test('large Calc HTML selections respect the output budget without closing the document', { skip: !entry || !native, timeout: 120000 }, async () => {
  const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
  const files = unzipSync(await readFile(new URL('./fixtures/one-sheet.xlsx', import.meta.url)));
  const rows = Array.from({ length: 120 }, (_, r) => `<row r="${r + 1}">${Array.from({ length: 32 }, (_, c) => {
    const column = c < 26 ? String.fromCharCode(65 + c) : `A${String.fromCharCode(65 + c - 26)}`;
    return `<c r="${column}${r + 1}" t="inlineStr"><is><t>Cell-${r}-${c} ${'formatted '.repeat(16)}</t></is></c>`;
  }).join('')}</row>`).join('');
  files['xl/worksheets/sheet1.xml'] = strToU8(strFromU8(files['xl/worksheets/sheet1.xml']).replace(/<sheetData>[\s\S]*?<\/sheetData>/, `<sheetData>${rows}</sheetData>`));
  const bytes = zipSync(files);
  for (const maxOutputBytes of [8 * 1024 * 1024, 1024 * 1024]) {
    const doc = await openDocument({ bytes, format: 'xlsx', options: { maxOutputBytes } });
    try {
      await doc.dispatch('GoToCell', { ToPoint: { type: 'string', value: 'A1:AF120' } });
      if (maxOutputBytes > 1024 * 1024) {
        const html = await doc.getSelection('text/html');
        assert.ok(Buffer.byteLength(html) > 1024 * 1024);
        assert.match(html, /Cell-119-31/);
      } else await assert.rejects(doc.getSelection('text/html'), /response exceeds output limit/);
      assert.equal((await doc.getInfo()).documentType, 'spreadsheet');
      await doc.dispatch('GoToCell', { ToPoint: { type: 'string', value: 'A1' } });
      assert.match(await doc.getSelection('text/plain;charset=utf-8'), /Cell-0-0/);
    } finally { await doc.close(); }
  }
});

for (const format of ['docx', 'pptx', 'xlsx']) test(`${format}: modified Escape cancels selection without opening a native command popup`, {
  skip: !entry || !native, timeout: 120000,
}, async () => {
  const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
  const doc = await openDocument({ bytes: officeFuzzFixture(format, 1), format });
  try {
    for (const modifiers of [4096, 8192, 4096 | 8192, 16384]) {
      await doc.input({ op: 'key', type: 0, key: 1281 | modifiers, character: 0 });
      await doc.input({ op: 'key', type: 1, key: 1281 | modifiers, character: 0 });
      assert.equal((await doc.getInfo()).documentType, { docx: 'text', pptx: 'presentation', xlsx: 'spreadsheet' }[format]);
      assert.equal(doc.revision, 0);
    }
  } finally { await doc.close(); }
});
