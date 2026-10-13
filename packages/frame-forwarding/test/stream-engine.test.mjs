/** Build and run real producer streaming with instrumented native engine callbacks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('engine streaming skips unchanged frames without losing pending changes', { timeout: 90000 }, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-render-stream-'));
  t.after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid stream fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const output = join(temporary, 'prebuilds', `${process.platform}-${process.arch}`);
  await mkdir(output, { recursive: true });
  const nodeInclude = process.env.DSH_NODE_INCLUDE;
  assert.ok(nodeInclude, 'Stream fixture requires the native build Node headers');
  const sources = ['src/receiver.cc', 'test/stream-engine.cc', 'src/producer.cc', 'src/transport.cc'];
  const library = join(output, 'frame-forwarding.node');
  const args = process.platform === 'win32'
    ? ['/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602', '/Iinclude', '/Isrc', `/I${nodeInclude}`,
      '/DNAPI_VERSION=8', '/DNODE_GYP_MODULE_NAME=dsh_frame_forwarding', '/LD', ...sources, 'src/win-delay-load.cc',
      `/Fo${temporary}/`, '/link', '/DELAYLOAD:node.exe', 'delayimp.lib', `/OUT:${library}`,
      process.env.DSH_NODE_LIB, 'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib', 'user32.lib', 'gdi32.lib', 'comctl32.lib', 'ole32.lib', 'windowscodecs.lib']
    : ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17', '-O2', '-fPIC', '-Iinclude', '-Isrc', `-I${nodeInclude}`, '-DNAPI_VERSION=8',
      '-DNODE_GYP_MODULE_NAME=dsh_frame_forwarding', '-shared', '-undefined', 'dynamic_lookup', ...sources,
      '-framework', 'IOSurface', '-framework', 'CoreFoundation', '-lbsm', '-o', library];
  if (process.platform === 'win32') assert.ok(process.env.DSH_NODE_LIB, 'Stream fixture requires the Node import library');
  const build = spawnSync(process.platform === 'win32' ? 'cl' : 'clang++', args, {
    cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  await copyFile(join(root, 'index.mjs'), join(temporary, 'index.mjs'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(root, 'test/stream-engine-runner.mjs'), temporary], {
    cwd: root, env, encoding: 'utf8', timeout: 45000, windowsHide: true,
  });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, result.stdout + result.stderr);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  t.diagnostic(result.stdout.trim());
});
