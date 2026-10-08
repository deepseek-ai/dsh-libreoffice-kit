/** Executed after copying into the isolated installed consumer. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { zipSync, strToU8 } from 'fflate';
import { createConverter } from '@deepseek-ai/libreoffice-kit';
import { linkedDocumentParts } from './runtime-linked-fixture.mjs';
import { embeddedPdfDocumentParts } from './runtime-embedded-pdf-fixture.mjs';
import { renderOfficeCliContent, renderOfficeContent, verifyFontCacheContent } from './test/runtime-render-content.mjs';

import { verifyMissingWorksheet } from './test/runtime-worksheet.mjs';
import { runInstalledCliFuzz } from './test/runtime-cli-fuzz.mjs';

const consumer = process.cwd();
const outputDirectory = resolve(consumer, `smoke-${process.argv[2]}`);
await mkdir(outputDirectory);
process.chdir(outputDirectory);

const parts = {
  '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>LibreOffice Kit installed conversion 你好</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>',
};
const inputPath = resolve('roundtrip.docx');
const outputPath = resolve('roundtrip.pdf');
await writeFile(inputPath, zipSync(Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, strToU8(value)]))));
const converter = await createConverter();
let requests = 0;
const server = createServer((_request, response) => {
  requests++;
  response.writeHead(200, { 'Content-Type': 'image/png' });
  response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));
});
try {
  assert.equal(converter.backend, process.argv[2]);
  // Exercise the installed command shim as well as the CLI's literal-argument entry.
  const capabilities = process.platform === 'win32'
    ? execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'node_modules\\.bin\\dsoffice.cmd capabilities --json'], { cwd: consumer, encoding: 'utf8', timeout: 30_000 })
    : execFileSync('./node_modules/.bin/dsoffice', ['capabilities', '--json'], { cwd: consumer, encoding: 'utf8', timeout: 30_000 });
  assert.equal(JSON.parse(capabilities).runtime.backend, process.argv[2]);
  const missingWorksheet = await verifyMissingWorksheet(converter, createRequire(import.meta.url).resolve('@deepseek-ai/libreoffice-kit/cli'), resolve('missing-worksheet'), process.argv[2]);
  const cliFuzz = await runInstalledCliFuzz(createRequire(import.meta.url).resolve('@deepseek-ai/libreoffice-kit/cli'), resolve('cli-fuzz'), process.argv[2]);
  const rasterChecks = {};
  const rasterErrors = [];
  for (const [name, render] of [
    ['rendering', () => renderOfficeContent(converter, resolve('rendering'), process.argv[2])],
    ['cliRendering', () => renderOfficeCliContent(createRequire(import.meta.url).resolve('@deepseek-ai/libreoffice-kit/cli'), resolve('cli-rendering'), process.argv[2])],
  ]) {
    console.log(`Installed ${converter.backend} ${name}: DOCX, XLSX, and PPTX direct raster content`);
    try { rasterChecks[name] = await render(); }
    catch (error) { rasterErrors.push(error); }
  }
  if (rasterErrors.length) throw new AggregateError(rasterErrors, 'Installed Office raster checks failed');
  const { rendering, cliRendering } = rasterChecks;
  console.log(`Installed ${converter.backend}: identical pixels across metadata cache states`);
  const fontCacheContent = await verifyFontCacheContent(createConverter, resolve('font-cache-rendering'), process.argv[2]);
  console.log(`Installed ${converter.backend}: DOCX conversion`);
  const result = await converter.render({ inputPath, outputPath });
  const pdf = await readFile(outputPath);
  assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.match(pdf.subarray(-2048).toString('latin1'), /%%EOF/);
  const formats = { docx: { backend: result.backend, pdfBytes: pdf.length, missingFonts: result.missingFonts } };
  for (const [extension, fixture] of [['doc', 'one-page.doc'], ['xls', 'one-sheet.xls'], ['ppt', 'one-slide.ppt'], ['xlsx', 'one-sheet.xlsx'], ['pptx', 'one-slide.pptx']]) {
    console.log(`Installed ${converter.backend}: ${extension.toUpperCase()} conversion`);
    const formatOutput = resolve(`roundtrip.${extension}.pdf`);
    const converted = await converter.render({ inputPath: resolve(consumer, 'test', 'fixtures', fixture), outputPath: formatOutput });
    const bytes = await readFile(formatOutput);
    assert.equal(converted.backend, converter.backend);
    assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-', `${extension} output is not PDF`);
    assert.match(bytes.subarray(-2048).toString('latin1'), /%%EOF/, `${extension} PDF is incomplete`);
    assert.ok(bytes.length > 100, `${extension} PDF is empty`);
    formats[extension] = { backend: converted.backend, pdfBytes: bytes.length, missingFonts: converted.missingFonts };
  }
  const embeddedInput = resolve('embedded-pdf.docx');
  console.log(`Installed ${converter.backend}: embedded PDF-in-EMF conversion`);
  const embeddedOutput = resolve('embedded-pdf.pdf');
  await writeFile(embeddedInput, zipSync(Object.fromEntries(Object.entries(embeddedPdfDocumentParts())
    .map(([name, value]) => [name, typeof value === 'string' ? strToU8(value) : value]))));
  await converter.render({ inputPath: embeddedInput, outputPath: embeddedOutput });
  const embeddedPdf = await readFile(embeddedOutput);
  assert.match(embeddedPdf.toString('latin1'), /\/Subtype\s*\/Image\b/, 'Embedded PDF-in-EMF graphic disappeared from the exported document');
  const embeddedGraphics = { pdfInEmf: true, pdfBytes: embeddedPdf.length };
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/linked-image.png`;
  await (await fetch(url)).arrayBuffer();
  assert.equal(requests, 1, 'External resource sentinel did not observe its positive control');
  requests = 0;
  const externalParts = linkedDocumentParts(`http://127.0.0.1:${server.address().port}`);
  console.log(`Installed ${converter.backend}: blocked external resource conversion`);
  const externalInput = resolve('external.docx');
  const externalOutput = resolve('external.pdf');
  await writeFile(externalInput, zipSync(Object.fromEntries(Object.entries(externalParts).map(([name, value]) => [name, strToU8(value)]))));
  await converter.render({ inputPath: externalInput, outputPath: externalOutput });
  assert.equal((await readFile(externalOutput)).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.equal(requests, 0, 'Document conversion fetched an external HTTP image');
  await writeFile(resolve(consumer, 'smoke-result.json'), `${JSON.stringify({ backend: result.backend, pdfBytes: pdf.length, missingFonts: result.missingFonts, externalRequests: requests, formats, rendering, cliRendering, fontCacheContent, missingWorksheet, cliFuzz, embeddedGraphics })}\n`);
} finally {
  await converter.dispose();
  if (server.listening) {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}
