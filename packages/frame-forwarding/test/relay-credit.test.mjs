/** GPU relay ownership and independent resource budgets; fixture compilation has a separate budget. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('relay returns source credits independently of held presentation textures', {
  timeout: 120000, skip: process.platform !== 'win32',
}, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-render-relay-credit-'));
  t.after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid relay fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const output = join(temporary, 'prebuilds', `win32-${process.arch}`);
  await mkdir(output, { recursive: true });
  const receiver = await readFile(join(root, 'src/receiver.cc'), 'utf8');
  const selection = 'return producer == display ? PresentationPath::gpu_copy : PresentationPath::cpu_relay;';
  assert.ok(receiver.includes(selection));
  await writeFile(join(temporary, 'relay-credit-receiver.inc'), receiver
    .replace('if (producer == display && keyed_mutex) return PresentationPath::shared_texture;', '')
    .replace(selection, 'return PresentationPath::cpu_relay;'));
  assert.ok(process.env.DSH_NODE_INCLUDE && process.env.DSH_NODE_LIB);
  const build = spawnSync('cl', ['/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602',
    '/Iinclude', '/Isrc', `/I${temporary}`, `/I${process.env.DSH_NODE_INCLUDE}`, '/DNAPI_VERSION=8', '/DNODE_GYP_MODULE_NAME=dsh_frame_forwarding', '/LD',
    'test/relay-credit.cc', 'src/node-producer.cc', 'src/producer.cc', 'src/transport.cc', 'src/win-delay-load.cc',
    `/Fo${temporary}/`, '/link', '/DELAYLOAD:node.exe', 'delayimp.lib', `/OUT:${join(output, 'frame-forwarding.node')}`,
    process.env.DSH_NODE_LIB, 'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib', 'user32.lib', 'gdi32.lib', 'comctl32.lib', 'ole32.lib', 'windowscodecs.lib'],
  { cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  await copyFile(join(root, 'index.mjs'), join(temporary, 'index.mjs'));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(root, 'test/relay-credit-runner.mjs'), temporary], {
    cwd: root, env, encoding: 'utf8', timeout: 45000, windowsHide: true,
  });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, result.stdout + result.stderr);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  t.diagnostic(result.stdout.trim());
});
