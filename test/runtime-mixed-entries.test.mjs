/** Conversion and preview entry points share one Windows FFI registry. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { officeFuzzFixture } from './runtime-fixture.mjs';

const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
for (const order of ['conversion-first', 'preview-first']) test(`${order}: installed entry points can coexist in one process`, {
  skip: !entry || !['darwin', 'win32'].includes(process.platform), timeout: 120000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-mixed-entries-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'input.docx'), output = join(directory, 'output.pdf');
  await writeFile(input, officeFuzzFixture('docx', 0));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { pathToFileURL } from 'node:url';
    const [entry, order, input, output] = process.argv.slice(1);
    const { createConverter } = await import(pathToFileURL(entry).href);
    const { openDocument } = await import(new URL('./editor.js', pathToFileURL(entry)).href);
    const converter = await createConverter();
    let document;
    const preview = async () => {
      document = await openDocument({ bytes: await readFile(input), format: 'docx' });
      assert.equal((await document.getInfo()).documentType, 'text');
    };
    try {
      if (order === 'preview-first') await preview();
      await converter.render({ inputPath: input, outputPath: output });
      assert.equal((await readFile(output)).subarray(0, 5).toString(), '%PDF-');
      if (order === 'conversion-first') await preview();
      await document.dispatch('SelectAll');
      assert.ok((await document.getSelection('text/html')).length > 0);
    } finally { try { await document?.close(); } finally { await converter.dispose(); } }
  `, entry, order, input, output], { encoding: 'utf8', timeout: 110000, env: { ...process.env, NODE_OPTIONS: '' } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
