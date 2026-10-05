/** Exercise the unmodified installed addon in Electron without compiling a fixture. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

test('the installed addon presents, restores and closes native Electron windows', {
  timeout: 60000, skip: process.platform !== 'win32',
}, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const sdk = process.env.DSH_NATIVE_RENDER_PACKAGE_ROOT ? resolve(process.env.DSH_NATIVE_RENDER_PACKAGE_ROOT) : root;
  const temporary = await mkdtemp(join(tmpdir(), 'kit-installed-window-'));
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const result = spawnSync(createRequire(import.meta.url)('electron'), [join(root, 'test/installed-window-runner.cjs'), sdk, temporary], {
    cwd: temporary, env, encoding: 'utf8', timeout: 45000, windowsHide: true,
  });
  await writeFile(join(temporary, 'process.log'), `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (result.error || result.signal || result.status !== 0) {
    const diagnostics = resolve(process.env.DSH_NATIVE_RENDER_DIAGNOSTICS ?? join(tmpdir(), 'kit-native-render-diagnostics'));
    await mkdir(diagnostics, { recursive: true });
    const retained = await mkdtemp(join(diagnostics, 'installed-window-'));
    for (const name of await readdir(temporary)) {
      if (name === 'result.json' || name === 'process.log' || name.endsWith('.png'))
        await copyFile(join(temporary, name), join(retained, name));
    }
    t.diagnostic(`Installed native window failure artifacts: ${retained}`);
  }
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, result.stdout + result.stderr);
  const report = JSON.parse(await readFile(join(temporary, 'result.json'), 'utf8'));
  assert.equal(result.status, 0, JSON.stringify(report, null, 2) + result.stdout + result.stderr);
  assert.equal(report.passed, true);
  t.diagnostic(JSON.stringify(report));
});
