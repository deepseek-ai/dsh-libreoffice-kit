/** Exercise packaged browser, Main and sandboxed preload exports with actual shared textures. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsdown';

async function verifyPresentationResult(result, temporary, {
  prefix, diagnostic, validateReport = () => {},
  diagnosticsRoot = resolve(process.env.DSH_FRAME_FORWARDING_DIAGNOSTICS ?? join(tmpdir(), 'kit-frame-forwarding-diagnostics')),
}) {
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  await writeFile(join(temporary, 'process.log'), `${JSON.stringify({
    status: result.status, signal: result.signal, error: result.error?.message,
  })}\n${output}`);
  let report, reportError;
  try { report = JSON.parse(await readFile(join(temporary, 'result.json'), 'utf8')); }
  catch (error) { reportError = error; }
  try {
    assert.equal(result.error, undefined, `${result.error}\n${output}`);
    assert.equal(result.signal, null, output);
    assert.equal(result.status, 0, `${JSON.stringify(report, null, 2)}\n${output}`);
    if (reportError) throw reportError;
    validateReport(report);
  } catch (error) {
    await mkdir(diagnosticsRoot, { recursive: true });
    const retained = await mkdtemp(join(diagnosticsRoot, `${prefix}-`));
    for (const name of await readdir(temporary)) {
      if (name === 'result.json' || name === 'process.log' || name === 'phases.jsonl' || name.endsWith('.png'))
        await copyFile(join(temporary, name), join(retained, name));
    }
    diagnostic(`Native presentation failure artifacts: ${retained}`);
    throw error;
  }
  return report;
}

test('installed presentation transfers, paints, captures and releases real Electron textures', {
  timeout: 120000, skip: !['darwin', 'win32'].includes(process.platform),
}, async t => {
  const sdk = process.env.DSH_FRAME_FORWARDING_PACKAGE_ROOT;
  assert(sdk, 'Set DSH_FRAME_FORWARDING_PACKAGE_ROOT to an installed Kit frame-forwarding directory');
  const installed = resolve(sdk, '..');
  const temporary = await mkdtemp(join(tmpdir(), 'kit-installed-presentation-'));
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  // Resolve all tested implementations through the installed package's public export map.
  const require = createRequire(join(installed, 'package.json'));
  const entries = Object.fromEntries(['browser', 'electron', 'electron/preload'].map(name =>
    [name, require.resolve(`@deepseek-ai/libreoffice-kit/frame-forwarding/${name}`)]));
  for (const [name, platform, format] of [['preload', 'node', 'cjs'], ['renderer', 'browser', 'iife']]) {
    const source = fileURLToPath(new URL(`./presentation-${name}.mjs`, import.meta.url));
    await build({ config: false, entry: { [name]: source }, outDir: temporary, platform, format,
      alias: { '@deepseek-ai/libreoffice-kit/frame-forwarding/browser': entries.browser,
        '@deepseek-ai/libreoffice-kit/frame-forwarding/electron/preload': entries['electron/preload'] },
      deps: { neverBundle: ['electron'], alwaysBundle: [/^@deepseek-ai\/libreoffice-kit\//], onlyBundle: false },
      dts: false, clean: false, sourcemap: false });
  }
  await copyFile(new URL('./presentation-runner.cjs', import.meta.url), join(temporary, 'main.cjs'));
  await mkdir(join(temporary, 'app'));
  await writeFile(join(temporary, 'app/package.json'), JSON.stringify({ main: '../main.cjs' }));
  await writeFile(join(temporary, 'index.html'), '<!doctype html><body><script src="./renderer.iife.js"></script></body>');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const result = spawnSync(createRequire(import.meta.url)('electron'),
    [join(temporary, 'app'), resolve(sdk), entries.electron, temporary], {
      cwd: temporary, env, encoding: 'utf8', timeout: 75000, windowsHide: true,
    });
  const report = await verifyPresentationResult(result, temporary, {
    prefix: 'installed-presentation', diagnostic: message => t.diagnostic(message),
    validateReport: report => {
      assert.equal(report.passed, true);
      assert.deepEqual(report.released, [1, 2, 3, 4]);
      assert.equal(report.captures, 2);
    },
  });
  t.diagnostic(JSON.stringify(report));
});
