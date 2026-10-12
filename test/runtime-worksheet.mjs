/** Installed-engine checks for exact worksheet selection and recovery after rejection. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { assertOfficePixels } from './runtime-render-content.mjs';
const executeFile = promisify(execFile);

/** Reuse one converter after missing-sheet failures, then open its recalculated workbook again. */
export async function verifyMissingWorksheet(converter, cliPath, directory, expectedBackend) {
  assert.equal(converter.backend, expectedBackend);
  await mkdir(directory);
  const inputPath = join(directory, '工作簿.xlsx');
  await writeFile(inputPath, await readFile(new URL('./fixtures/color-blocks.xlsx', import.meta.url)));
  const sheet = '不存在 missing worksheet';
  const rejected = [];
  for (const operation of ['render', 'convert']) {
    const output = join(directory, operation === 'render' ? 'missing-images' : 'missing.csv');
    const code = operation === 'render' ? 'invalid-document' : 'failed';
    await assert.rejects(operation === 'render'
      ? converter.renderImages({ inputPath, outputDir: output, sheet, range: 'A1:B2' })
      : converter.convert({ inputPath, outputPath: output, sheet }), error => {
      assert.equal(error.name, 'ConversionError', error.message);
      assert.equal(error.code, code);
      assert.match(error.message, /worksheet.*(?:not exist|not found)/i);
      return true;
    });
    await assert.rejects(stat(output), { code: 'ENOENT' });
    rejected.push(operation);
  }
  const recalculated = join(directory, 'recalculated.xlsx');
  await converter.recalculate({ inputPath, outputPath: recalculated });
  const rendered = await converter.renderImages({ inputPath: recalculated, outputDir: join(directory, 'recovered-images'), sheet: 'Render', range: 'A1:B2', dpi: 72 });
  assert.equal(rendered.backend, expectedBackend);
  assert.equal(rendered.images.length, 1);
  assertOfficePixels(await readFile(rendered.images[0].path), 'reopened workbook after missing worksheet');
  const csv = join(directory, 'recovered.csv');
  await converter.convert({ inputPath: recalculated, outputPath: csv, sheet: 'Render' });
  assert.match(await readFile(csv, 'utf8'), /RED/);
  const pdf = join(directory, 'recovered.pdf');
  await converter.convert({ inputPath: recalculated, outputPath: pdf });
  assert.equal((await readFile(pdf)).subarray(0, 5).toString(), '%PDF-');
  const cliRejected = [];
  for (const operation of ['render', 'convert', 'recalculate']) {
    const output = join(directory, operation === 'render' ? 'cli-missing-images' : `cli-missing.${operation === 'convert' ? 'csv' : 'xlsx'}`);
    await assert.rejects(executeFile(process.execPath, [cliPath, operation, '--input', inputPath,
      operation === 'render' ? '--output-dir' : '--output', output, '--sheet', sheet, '--timeout-ms', '90000',
      ...(operation === 'render' ? ['--range', 'A1:B2'] : [])], {
      encoding: 'utf8', timeout: 100_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    }), error => {
      assert.equal(error.code, 1, `${operation} must exit normally with a JSON error: ${error.stderr}`);
      assert.equal(error.killed, false);
      assert.equal(error.signal, null);
      assert.equal(error.stdout, '');
      const failure = JSON.parse(error.stderr.trim());
      assert.equal(failure.code, operation === 'render' ? 'invalid-document' : 'failed');
      assert.match(failure.error, operation === 'recalculate' ? /--sheet is supported only for CSV/ : /worksheet.*(?:not exist|not found)/i);
      return true;
    });
    await assert.rejects(stat(output), { code: 'ENOENT' });
    cliRejected.push(operation);
  }
  return { backend: expectedBackend, rejected, cliRejected, recovered: ['recalculate', 'render', 'csv', 'pdf'] };
}
