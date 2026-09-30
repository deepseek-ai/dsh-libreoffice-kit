/** Real installed CLI fuzzing; engines are supplied by release qualification. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCliFuzz, runInstalledCliFuzz } from './runtime-cli-fuzz.mjs';
const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
test('installed CLI accepts a seeded Office corpus and contains rejected operations', { skip: !entry, timeout: 900_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kit-cli-fuzz-'));
  try {
    const result = await runInstalledCliFuzz(join(dirname(entry), 'cli.js'), root,
      process.env.LIBREOFFICE_RUNTIME_EXPECT_BACKEND, Number(process.env.LIBREOFFICE_FUZZ_SEEDS ?? '2'));
    console.log(JSON.stringify(result));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('CLI qualification stops before document operations when the host loads another version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kit-cli-version-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  await assert.rejects(runCliFuzz({ directory: root, seeds: 2, backend: 'native', version: '0.1.5',
    execute: async () => {
      calls++;
      return { code: 0, timedOut: false, stderr: '', stdout: JSON.stringify({ runtime: { backend: 'native', version: '0.1.4' } }) };
    },
  }), /CLI capabilities failed/);
  assert.equal(calls, 1);
});
