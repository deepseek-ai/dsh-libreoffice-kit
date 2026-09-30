/** Seeded CLI corpus shared by installed-engine checks and product-host qualification. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PNG } from 'pngjs';
import { officeFuzzFixture } from './runtime-fixture.mjs';
const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Generate formulas with deliberately stale cached values and varied exact worksheet names. */
export function workbookFuzzFixture(seed) {
  const files = unzipSync(officeFuzzFixture('xlsx', seed));
  const sheet = ['数据 空格', "Sheet 'quoted' end", 'Summary & totals', 'مرحبا'][seed % 4];
  let book = strFromU8(files['xl/workbook.xml']).replace(/(<sheet\b[^>]*\bname=")[^"]*/, `$1${xml(sheet)}`);
  book = book.replace('</sheets>', '<sheet name="Lookup &amp; values" sheetId="2" r:id="rId2"/><sheet name="隐藏 sheet" sheetId="3" state="hidden" r:id="rId3"/></sheets>');
  files['xl/workbook.xml'] = strToU8(book);
  for (const index of [2, 3]) {
    files['xl/_rels/workbook.xml.rels'] = strToU8(strFromU8(files['xl/_rels/workbook.xml.rels']).replace('</Relationships>', `<Relationship Id="rId${index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index}.xml"/></Relationships>`));
    files['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml']).replace('</Types>', `<Override PartName="/xl/worksheets/sheet${index}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`));
    files[`xl/worksheets/sheet${index}.xml`] = strToU8(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>${seed * 4 + 3}</v></c></row></sheetData></worksheet>`);
  }
  const a = seed + 1, b = seed * 3 + 2;
  files['xl/worksheets/sheet1.xml'] = strToU8(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:B3"/><sheetViews><sheetView workbookViewId="0" rightToLeft="${seed % 2}"/></sheetViews><sheetData><row r="1"><c r="A1"><v>${a}</v></c><c r="B1"><f>A1+A2</f><v>-999</v></c></row><row r="2"><c r="A2"><v>${b}</v></c><c r="B2"><f>SUM(A1:A2)+'Lookup &amp; values'!A1</f><v>-999</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>${xml(sheet)}</t></is></c></row></sheetData></worksheet>`);
  return { bytes: zipSync(files, { level: seed % 3 }), sheet, sum: a + b, a, b };
}

function pagedFixture(extension, seed) {
  const files = unzipSync(officeFuzzFixture(extension, seed));
  const pages = 1 + seed % 3;
  if (extension === 'docx') {
    const text = strFromU8(files['word/document.xml']);
    const paragraph = /<w:p>[\s\S]*?<\/w:p>/.exec(text)[0];
    files['word/document.xml'] = strToU8(text.replace(paragraph,
      Array.from({ length: pages }, (_, index) => `${index ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : ''}${paragraph}`).join('')));
  } else {
    for (let page = 2; page <= pages; page++) {
      files[`ppt/slides/slide${page}.xml`] = files['ppt/slides/slide1.xml'];
      files['ppt/presentation.xml'] = strToU8(strFromU8(files['ppt/presentation.xml']).replace('</p:sldIdLst>', `<p:sldId id="${255 + page}" r:id="rId${page}"/></p:sldIdLst>`));
      files['ppt/_rels/presentation.xml.rels'] = strToU8(strFromU8(files['ppt/_rels/presentation.xml.rels']).replace('</Relationships>', `<Relationship Id="rId${page}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${page}.xml"/></Relationships>`));
      files['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml']).replace('</Types>', `<Override PartName="/ppt/slides/slide${page}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`));
    }
  }
  return zipSync(files, { level: seed % 3 });
}

async function absent(path) { await assert.rejects(stat(path), { code: 'ENOENT' }); }

/** Check column placement and the upright F glyph independently of the engine's font rasterizer. */
export function assertSheetOrientation(bytes, rtl, singleColumn = false) {
  const { width, height, data } = PNG.sync.read(bytes);
  const red = [], blue = [], glyphs = Array.from({ length: singleColumn ? 1 : 2 }, () => []);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, [r, g, b, a] = data.subarray(i, i + 4);
    if (a < 240) continue;
    if (r > 160 && g < 100 && b < 100) red.push(x);
    if (r < 100 && g > 80 && g < 160 && b > 160) blue.push(x);
    if (Math.max(r, g, b) < 80) glyphs[singleColumn ? 0 : x < width / 2 ? 0 : 1].push(x);
  }
  assert.ok(blue.length > 100, 'Column B blue fill is missing');
  if (singleColumn) assert.equal(red.length, 0, 'Column B crop includes column A');
  else {
    assert.ok(red.length > 100, 'Column A red fill is missing');
    const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
    assert.equal(mean(red) > mean(blue), rtl, 'Worksheet columns have the wrong visual direction');
  }
  for (const xs of glyphs) {
    assert.ok(xs.length > 10, 'F glyph is missing');
    const middle = (Math.min(...xs) + Math.max(...xs)) / 2;
    const left = xs.filter(x => x < middle).length, right = xs.filter(x => x > middle).length;
    assert.ok(left > right * 1.2, 'F glyph is horizontally mirrored');
  }
}

async function verifyFile(path, format) {
  const bytes = await readFile(path);
  assert.ok(bytes.length > 0, `${format} output must not be empty`);
  if (format === 'pdf') {
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.match(bytes.subarray(-2048).toString(), /%%EOF/);
  } else if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(format)) {
    const files = unzipSync(bytes);
    assert.ok(Object.keys(files).length > 2, `${format} must be a readable package`);
  }
}

/** Execute all CLI commands against valid, malformed, bounded, and rejected selections with reproducible inputs. */
export async function runCliFuzz({ execute, directory, seeds = 12, backend, version, record = () => {} }) {
  assert.ok(Number.isSafeInteger(seeds) && seeds > 0, 'seeds must be a positive integer');
  await mkdir(directory, { recursive: true });
  let count = 0, invocations = 0, limits = [];
  const failures = [];
  async function check(label, action) {
    const start = performance.now();
    try { await action(); record({ label, ok: true, milliseconds: performance.now() - start }); }
    catch (error) { const failure = { label, error: error.stack ?? String(error) }; failures.push(failure); record({ ...failure, ok: false }); }
    count++;
  }
  async function invoke(args, expectedCode = 0, message) {
    invocations++;
    const result = await execute(args.includes('--timeout-ms') ? args : [...args, '--timeout-ms', '90000']);
    assert.equal(result.timedOut, false, `CLI deadline exceeded: ${args.join(' ')}`);
    assert.equal(result.code, expectedCode, `CLI exit: ${JSON.stringify(result)}`);
    const data = JSON.parse((expectedCode === 0 ? result.stdout : result.stderr).trim());
    if (expectedCode === 0) assert.equal(data.backend, backend);
    else { assert.equal(result.stdout, ''); if (message) assert.match(data.error, message); }
    return data;
  }
  await check('capabilities', async () => {
    invocations++;
    const result = await execute(['capabilities', '--json']);
    assert.equal(result.code, 0); assert.equal(result.timedOut, false);
    const data = JSON.parse(result.stdout);
    assert.equal(data.runtime.backend, backend);
    if (version !== undefined) assert.equal(data.runtime.version, version);
    assert.ok(data.conversions.length >= 3);
    assert.equal(data.recalculation.preservesFormulas, true);
    limits = data.options.limits;
    assert.ok(limits.length >= 9);
  });
  assert.equal(failures.length, 0, `CLI capabilities failed: ${JSON.stringify(failures)}`);
  for (let seed = 0; seed < seeds; seed++) {
    const root = join(directory, `seed-${seed} 空格 & 'quoted'`);
    await mkdir(root);
    const book = workbookFuzzFixture(seed);
    await check(`${seed}/xlsx/pixel-orientation`, async () => {
      const files = unzipSync(await readFile(new URL('./fixtures/color-blocks.xlsx', import.meta.url)));
      files['xl/worksheets/sheet1.xml'] = strToU8(strFromU8(files['xl/worksheets/sheet1.xml'])
        .replace('showGridLines="0"', `showGridLines="0" rightToLeft="${seed % 2}"`)
        .replace('<t>RED</t>', '<t>F</t>').replace('<t>BLUE</t>', '<t>F</t>'));
      const input = join(root, 'orientation.xlsx');
      await writeFile(input, zipSync(files, { level: seed % 3 }));
      for (const range of ['A1:B1', 'B1']) {
        const result = await invoke(['render', '--input', input, '--output-dir', join(root, `orientation-${range.replace(':', '-')}`),
          '--sheet', 'Render', '--range', range, '--dpi', String([72, 96, 144][seed % 3])]);
        assert.equal(result.images.length, 1);
        assertSheetOrientation(await readFile(result.images[0].path), Boolean(seed % 2), range === 'B1');
      }
    });
    for (const extension of ['docx', 'xlsx', 'pptx']) {
      const input = join(root, `input.${extension}`);
      await writeFile(input, extension === 'xlsx' ? book.bytes : pagedFixture(extension, seed));
      const formats = extension === 'docx' ? ['pdf', 'docx', 'odt', 'txt'] : extension === 'xlsx' ? ['pdf', 'xlsx', 'ods', 'csv'] : ['pdf', 'pptx', 'odp'];
      for (const format of formats) await check(`${seed}/${extension}/convert-${format}`, async () => {
        const output = join(root, `${extension}-export.${format}`);
        await invoke(['convert', '--input', input, '--output', output, ...(format === 'csv' ? ['--sheet', book.sheet] : [])]);
        await verifyFile(output, format);
        if (format !== 'csv' && format !== 'txt') {
          const image = await invoke(['render', '--input', output, '--output-dir', join(root, `${extension}-${format}-reopened`),
            ...(format === 'xlsx' || format === 'ods' ? ['--sheet', book.sheet, '--range', 'A1:B3'] : ['--pages', '1']), '--dpi', '72']);
          assert.ok(image.images.length > 0);
        }
      });
      await check(`${seed}/${extension}/render`, async () => {
        const outputDir = join(root, `${extension}-images`);
        const result = await invoke(['render', '--input', input, '--output-dir', outputDir, '--dpi', String([72, 96, 144][seed % 3]),
          ...(extension === 'xlsx' ? ['--sheet', book.sheet, '--range', ['$A$1:B3', 'A1', 'A1:B2'][seed % 3]] : ['--pages', seed % 2 ? 'all' : '1'])]);
        assert.equal(result.images.length, extension === 'xlsx' || seed % 2 === 0 ? 1 : 1 + seed % 3);
        for (const image of result.images) {
          const png = await readFile(image.path);
          assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
          assert.ok(image.width > 0 && image.height > 0);
          const decoded = PNG.sync.read(png);
          assert.equal(decoded.width, image.width);
          assert.equal(decoded.height, image.height);
          let visible = 0;
          for (let i = 0; i < decoded.data.length; i += 4) if (decoded.data[i + 3] > 0 && Math.min(...decoded.data.subarray(i, i + 3)) < 240) visible++;
          assert.ok(visible > 0, 'Rendered page is blank');
        }
      });
    }
    for (const [extension, fixture] of [['doc', 'one-page.doc'], ['xls', 'one-sheet.xls'], ['ppt', 'one-slide.ppt']]) await check(`${seed}/${extension}/legacy-import`, async () => {
      const input = join(root, `legacy.${extension}`);
      await writeFile(input, await readFile(new URL(`./fixtures/${fixture}`, import.meta.url)));
      const output = join(root, `legacy-${extension}.pdf`);
      await invoke(['convert', '--input', input, '--output', output]);
      await verifyFile(output, 'pdf');
      const result = await invoke(['render', '--input', input, '--output-dir', join(root, `legacy-${extension}-images`), '--dpi', '72']);
      assert.ok(result.images.length > 0);
      if (extension === 'xls') {
        const recalculated = join(root, 'legacy-recalculated.xlsx');
        await invoke(['recalculate', '--input', input, '--output', recalculated]);
        await verifyFile(recalculated, 'xlsx');
      }
    });
    const input = join(root, 'input.xlsx');
    for (const format of ['xlsx', 'ods']) await check(`${seed}/recalculate-${format}`, async () => {
      const output = join(root, `recalculated.${format}`);
      await invoke(['recalculate', '--input', input, '--output', output]);
      await verifyFile(output, format);
      const saved = unzipSync(await readFile(output));
      if (format === 'xlsx') {
        assert.equal((strFromU8(saved['xl/workbook.xml']).match(/<sheet\b/g) ?? []).length, 3);
        const sheet = strFromU8(saved['xl/worksheets/sheet1.xml']);
        for (const [cell, value] of [['B1', book.sum], ['B2', book.sum * 2]]) {
          const match = new RegExp(`<c\\b[^>]*\\br="${cell}"[^>]*>([\\s\\S]*?)</c>`).exec(sheet);
          assert.ok(match, `${cell} missing`);
          assert.match(match[1], /<f\b/);
          assert.equal(Number(/<v>([^<]+)<\/v>/.exec(match[1])?.[1]), value);
        }
      }
      const csv = join(root, `recalculated-${format}.csv`);
      await invoke(['convert', '--input', output, '--output', csv, '--sheet', book.sheet]);
      const rows = (await readFile(csv, 'utf8')).replaceAll('\r', '').split('\n');
      assert.equal(rows[0], `${book.a},${book.sum}`);
      assert.equal(rows[1], `${book.b},${book.sum * 2}`);
    });
    await check(`${seed}/render/visible-and-hidden-sheets`, async () => {
      const all = await invoke(['render', '--input', input, '--output-dir', join(root, 'visible-sheets'), '--dpi', '72']);
      assert.deepEqual(all.images.map(image => image.sheet), [book.sheet, 'Lookup & values']);
      const hidden = await invoke(['render', '--input', input, '--output-dir', join(root, 'hidden-sheet'), '--sheet', '隐藏 sheet', '--range', 'A1', '--dpi', '72']);
      assert.equal(hidden.images.length, 1);
      assert.equal(hidden.images[0].sheet, '隐藏 sheet');
      assert.equal(all.images[0].rtl, Boolean(seed % 2));
    });
    await check(`${seed}/convert/ambiguous-sheet`, async () => {
      const output = join(root, 'ambiguous.csv');
      await invoke(['convert', '--input', input, '--output', output], 1, /requires.*sheet/i);
      await absent(output);
    });
    for (const command of ['render', 'convert', 'recalculate']) await check(`${seed}/${command}/missing-sheet`, async () => {
      const output = join(root, command === 'render' ? 'missing-images' : `missing-${command}.${command === 'convert' ? 'csv' : 'xlsx'}`);
      await invoke([command, '--input', input, command === 'render' ? '--output-dir' : '--output', output, '--sheet', `${book.sheet} missing`], 1, /worksheet|--sheet/i);
      await absent(output);
    });
    await check(`${seed}/render/invalid-range`, async () => {
      const output = join(root, 'bad-range');
      await invoke(['render', '--input', input, '--output-dir', output, '--sheet', book.sheet, '--range', ['A0', 'A1:', 'XFE1', 'B2:A1'][seed % 4]], 1);
      await absent(output);
    });
    await check(`${seed}/render/pixel-limit`, async () => {
      const output = join(root, 'pixel-limit');
      const error = await invoke(['render', '--input', join(root, 'input.docx'), '--output-dir', output, '--max-pixels', '1'], 1);
      assert.equal(error.code, 'output-too-large'); await absent(output);
    });
    for (const [flag, code] of [['max-input-bytes', 'input-too-large'], ['max-output-bytes', 'output-too-large'], ['timeout-ms', 'timeout']]) await check(`${seed}/convert/${flag}`, async () => {
      const output = join(root, `${flag}.pdf`);
      const args = ['convert', '--input', input, '--output', output, `--${flag}`, '1'];
      invocations++;
      const result = await execute(args);
      assert.equal(result.timedOut, false); assert.equal(result.code, 1);
      assert.equal(JSON.parse(result.stderr.trim()).code, code);
      await absent(output);
    });
    await check(`${seed}/render/page-count-limit`, async () => {
      const output = join(root, 'page-count-limit');
      const error = await invoke(['render', '--input', input, '--output-dir', output, '--max-pages', '1'], 1);
      assert.equal(error.code, 'output-too-large'); await absent(output);
    });
    for (const flag of ['max-archive-entries', 'max-uncompressed-bytes']) await check(`${seed}/convert/${flag}`, async () => {
      const output = join(root, `${flag}.pdf`);
      await invoke(['convert', '--input', input, '--output', output, `--${flag}`, '1'], 1);
      await absent(output);
    });
    for (const flag of limits) await check(`${seed}/options/${flag}`, async () => {
      const output = join(root, `invalid-${flag}.pdf`);
      await invoke(['convert', '--input', input, '--output', output, `--${flag}`, ['0', '-1', 'NaN', '1.5', '9007199254740992'][seed % 5]], 1);
      await absent(output);
    });
    await check(`${seed}/fonts/explicit-options`, async () => {
      const output = join(root, 'font-options.pdf'), fonts = join(root, 'empty-fonts');
      await mkdir(fonts);
      const args = ['convert', '--input', join(root, 'input.docx'), '--output', output,
        '--font-directory', fonts, '--initial-font-family', 'Fuzz Absent Font', '--font-fallbacks', JSON.stringify([['Fuzz Absent Font', 'Arial']]),
        '--max-font-files', '2', '--max-font-file-bytes', '1024', '--max-loaded-font-bytes', '2048', '--max-image-resolution', '72'];
      if (backend === 'wasm') {
        const error = await invoke(args, 1, /No usable fonts/);
        assert.equal(error.code, 'unavailable');
        await absent(output);
        return;
      }
      await invoke(args);
      await verifyFile(output, 'pdf');
    });
    for (const [label, extra] of [
      ['pages', ['--pages', ['0', '1,0', '-1', 'all,1', '999', '1.5'][seed % 6]]],
      ['dpi', ['--dpi', ['0', '-1', 'NaN', 'Infinity'][seed % 4]]],
      ['dimension', ['--max-dimension', '1']],
      ['unknown-option', [`--unknown-${seed}`, '1']],
    ]) await check(`${seed}/render/invalid-${label}`, async () => {
      const output = join(root, `invalid-${label}`);
      await invoke(['render', '--input', join(root, 'input.pptx'), '--output-dir', output, ...extra], 1);
      await absent(output);
    });
    await check(`${seed}/recalculate/non-workbook`, async () => {
      const output = join(root, 'not-a-workbook.xlsx');
      await invoke(['recalculate', '--input', join(root, 'input.docx'), '--output', output], 1);
      await absent(output);
    });
    await check(`${seed}/render/output-exists`, async () => {
      const output = join(root, 'existing-images');
      await mkdir(output); await writeFile(join(output, 'sentinel'), 'PRESERVE');
      await invoke(['render', '--input', input, '--output-dir', output], 1);
      assert.equal(await readFile(join(output, 'sentinel'), 'utf8'), 'PRESERVE');
    });
    await check(`${seed}/convert/output-exists`, async () => {
      const output = join(root, 'protected.pdf'); await writeFile(output, 'PRESERVE');
      await invoke(['convert', '--input', input, '--output', output], 1);
      assert.equal(await readFile(output, 'utf8'), 'PRESERVE');
    });
    for (const command of ['render', 'convert', 'recalculate']) await check(`${seed}/${command}/corrupt-input`, async () => {
      const corrupt = join(root, 'corrupt.xlsx');
      await writeFile(corrupt, book.bytes.subarray(0, 10 + seed));
      const output = join(root, `${command}-corrupt${command === 'render' ? '' : command === 'convert' ? '.pdf' : '.xlsx'}`);
      await invoke([command, '--input', corrupt, command === 'render' ? '--output-dir' : '--output', output], 1);
      await absent(output);
    });
    await check(`${seed}/source-preserved`, async () => assert.deepEqual(await readFile(input), Buffer.from(book.bytes)));
  }
  const result = { schemaVersion: 1, platform: process.platform, arch: process.arch, backend, version, seeds, count, invocations, failures };
  await writeFile(join(directory, 'fuzz-result.json'), `${JSON.stringify(result, null, 2)}\n`);
  assert.equal(failures.length, 0, `CLI fuzz failures: ${JSON.stringify(failures)}`);
  return result;
}

/** Run the seeded corpus through the installed CLI in bounded child processes. */
export async function runInstalledCliFuzz(cli, directory, backend, seeds = 2) {
  const { version } = JSON.parse(await readFile(join(dirname(cli), '../package.json'), 'utf8'));
  return runCliFuzz({ directory, seeds, backend, version,
    execute: args => new Promise(resolve => {
      execFile(process.execPath, [cli, ...args],
        { encoding: 'utf8', timeout: 100_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr, timedOut: error?.killed ?? false }));
    }),
    record: result => { if (!result.ok) console.error(JSON.stringify(result)); },
  });
}
