/** Real installed CLI fuzzing; engines are supplied by release qualification. */
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInstalledCliFuzz } from './runtime-cli-fuzz.mjs';
const entry = process.env.LIBREOFFICE_RUNTIME_ENTRY;
test('installed CLI accepts a seeded Office corpus and contains rejected operations', { skip: !entry, timeout: 900_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kit-cli-fuzz-'));
  try {
    const result = await runInstalledCliFuzz(join(dirname(entry), 'cli.js'), root,
      process.env.LIBREOFFICE_RUNTIME_EXPECT_BACKEND, Number(process.env.LIBREOFFICE_FUZZ_SEEDS ?? '2'));
    console.log(JSON.stringify(result));
  } finally { await rm(root, { recursive: true, force: true }); }
});
