/** Real Electron child-window presentation, source ownership, and DOM input routing. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

test('native windows retain presented images and route pointer input to Electron', {
  timeout: 120000, skip: process.platform !== 'win32',
}, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-render-window-'));
  t.after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid native window fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const output = join(temporary, 'prebuilds', `win32-${process.arch}`);
  await mkdir(output, { recursive: true });
  const receiver = await readFile(join(root, 'src/receiver.cc'), 'utf8');
  const loop = await readFile(join(root, 'src/window-receiver.inc'), 'utf8');
  const crossAdapter = 'const bool cross_adapter = ledger->connected && producer_adapter != state.adapter;';
  const pendingAdapter = '!job.staging && job.event->adapter != state.adapter';
  assert.ok(receiver.includes('#include "window-receiver.inc"') && loop.includes(crossAdapter));
  assert.ok(loop.includes(pendingAdapter));
  await writeFile(join(temporary, 'window-test-receiver.inc'), receiver.replace('#include "window-receiver.inc"', '#include "window-test-loop.inc"'));
  // Force completed source readback on single-adapter CI as well as hybrid machines.
  await writeFile(join(temporary, 'window-test-loop.inc'), loop.replace(crossAdapter,
    'const bool cross_adapter = ledger->connected && ((controls.load() & 32) || producer_adapter != state.adapter);')
    .replace(pendingAdapter, '!job.staging && ((controls.load() & 64) || job.event->adapter != state.adapter)'));
  assert.ok(process.env.DSH_NODE_INCLUDE && process.env.DSH_NODE_LIB);
  const build = spawnSync('cl', ['/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602',
    '/Iinclude', '/Isrc', `/I${temporary}`, `/I${process.env.DSH_NODE_INCLUDE}`, '/DNAPI_VERSION=8', '/DNODE_GYP_MODULE_NAME=dsh_render', '/LD',
    'test/window-fixture.cc', 'src/node-producer.cc', 'src/producer.cc', 'src/transport.cc', 'src/window-presentation.cc', 'src/win-delay-load.cc',
    `/Fo${temporary}/`, '/link', '/DELAYLOAD:node.exe', 'delayimp.lib', `/OUT:${join(output, 'render.node')}`,
    process.env.DSH_NODE_LIB, 'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib', 'user32.lib', 'gdi32.lib', 'comctl32.lib', 'ole32.lib', 'windowscodecs.lib'],
  { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  await copyFile(join(root, 'index.mjs'), join(temporary, 'index.mjs'));
  const electron = createRequire(import.meta.url)('electron');
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [join(root, 'test/window-runner.cjs'), temporary], {
    cwd: root, env, encoding: 'utf8', timeout: 70000, windowsHide: true,
  });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(await readFile(join(temporary, 'result.json'), 'utf8'));
  if (result.status !== 0) {
    const diagnostics = process.env.DSH_NATIVE_RENDER_DIAGNOSTICS ? resolve(process.env.DSH_NATIVE_RENDER_DIAGNOSTICS) : join(tmpdir(), 'kit-native-render-diagnostics');
    await mkdir(diagnostics, { recursive: true });
    const retained = await mkdtemp(join(diagnostics, 'window-'));
    for (const name of await readdir(temporary)) {
      if (name === 'result.json' || /^failure-.*\.png$/.test(name)) await copyFile(join(temporary, name), join(retained, name));
    }
    t.diagnostic(`Native window failure artifacts: ${retained}`);
  }
  assert.equal(result.signal, null, result.stdout + result.stderr);
  assert.equal(result.status, 0, JSON.stringify(report, null, 2) + result.stdout + result.stderr);
  t.diagnostic(JSON.stringify(report));
});
