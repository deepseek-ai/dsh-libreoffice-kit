/** Receiver delivery failures, ownership retirement, and cleanup; fixture compilation has a separate budget. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('failed handle delivery returns budget while displayed frames survive receiver closure', {
  timeout: 90000, skip: process.platform !== 'win32',
}, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-render-receiver-fault-'));
  t.after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid receiver fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const output = join(temporary, 'prebuilds', `win32-${process.arch}`);
  await mkdir(output, { recursive: true });
  const nodeInclude = process.env.DSH_NODE_INCLUDE, nodeLib = process.env.DSH_NODE_LIB;
  assert.ok(nodeInclude && nodeLib, 'Receiver fault fixture requires the native build Node headers and import library');
  const build = spawnSync('cl', [
    '/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602', '/Iinclude', '/Isrc', `/I${nodeInclude}`,
    '/DNAPI_VERSION=8', '/DNODE_GYP_MODULE_NAME=dsh_frame_forwarding', '/LD',
    'test/receiver-fault.cc', 'src/node-producer.cc', 'src/producer.cc', 'src/transport.cc', 'src/win-delay-load.cc',
    `/Fo${temporary}/`, '/link', '/DELAYLOAD:node.exe', 'delayimp.lib', `/OUT:${join(output, 'frame-forwarding.node')}`,
    nodeLib, 'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib', 'user32.lib', 'gdi32.lib', 'comctl32.lib', 'ole32.lib', 'windowscodecs.lib',
  ], { cwd: root, encoding: 'utf8', timeout: 60000 });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  await copyFile(join(root, 'index.mjs'), join(temporary, 'index.mjs'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(root, 'test/receiver-fault-runner.mjs'), temporary], {
    cwd: root, env, encoding: 'utf8', timeout: 25000,
  });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, result.stdout + result.stderr);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

const cleanupModes = [
  'close-known-adapter', 'terminate',
  'forget-close', 'close-then-terminate', 'close-and-terminate',
];
for (const mode of cleanupModes) {
  test(`receiver cleanup without GPU work: ${mode}`, { timeout: 60000 }, () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|SECRET|TOKEN|PASSWORD/i.test(key)));
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [
      '--expose-gc', fileURLToPath(new URL('./receiver-cleanup-child.mjs', import.meta.url)), mode,
    ], { env, encoding: 'utf8', timeout: 25000, windowsHide: true });
    assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.signal, null, result.stdout + result.stderr);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, '');
    const expected = mode === 'forget-close' ? /collected all receivers/
      : mode.startsWith('close-') && mode.endsWith('-adapter') ? /receiver closed/ : /worker terminated/;
    assert.match(result.stdout, expected);
  });
}

test('submitted GPU work retains resources and budget until completion or device removal', { timeout: 60000 }, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-render-retirement-'));
  t.after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid retirement fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const [transport, receiver, relay] = await Promise.all([
    readFile(join(root, 'src/transport.cc'), 'utf8'), readFile(join(root, 'src/receiver.cc'), 'utf8'),
    readFile(join(root, 'src/relay-transport.inc'), 'utf8'),
  ]);
  const extract = (source, start, end) => {
    const first = source.indexOf(start), last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first, `Missing production fixture segment: ${start}`);
    return source.slice(first, last);
  };
  await Promise.all([
    writeFile(join(temporary, 'retirement-sync.inc'), extract(transport, 'struct ReadbackSync {', 'uintptr_t create_gpu_retry_timer()')),
    writeFile(join(temporary, 'retirement-budget.inc'), extract(receiver, 'struct GrantWake {', 'struct HeldFrame {')),
    writeFile(join(temporary, 'retirement-job.inc'), extract(receiver, 'struct GpuJob {', 'struct Receiver;')),
    writeFile(join(temporary, 'retirement-post.inc'), extract(receiver, '  bool post(GpuJob&& job)', '  void prepare_frame(')),
    writeFile(join(temporary, 'retirement-loop.inc'), extract(receiver, '  void copy_loop() {', '  void read_loop() {')),
    writeFile(join(temporary, 'retirement-path.inc'), extract(receiver, 'enum class PresentationPath', 'struct FrameLedger;')),
    writeFile(join(temporary, 'retirement-relay.inc'), extract(relay, 'class SourceAccess {', 'bool relay_prepare_sync(')),
    writeFile(join(temporary, 'retirement-relay-advance.inc'), extract(relay, 'bool relay_active(', 'bool relay_target(')),
  ]);
  const fixture = join(root, 'test/receiver-retirement.cc');
  const executable = join(temporary, process.platform === 'win32' ? 'retirement.exe' : 'retirement');
  const compiler = process.platform === 'win32' ? 'cl' : 'clang++';
  const args = process.platform === 'win32'
    ? ['/nologo', '/std:c++17', '/EHsc', '/MD', `/I${temporary}`, fixture, `/Fo${temporary}/`, `/Fe${executable}`]
    : ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17', '-pthread', '-I', temporary, fixture, '-o', executable];
  const build = spawnSync(compiler, args, { cwd: temporary, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const result = spawnSync(executable, [], { cwd: temporary, encoding: 'utf8', timeout: 25000, windowsHide: true });
  assert.equal(result.error, undefined, `${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, result.stdout + result.stderr);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /submitted-copy retirement passed/);
});
