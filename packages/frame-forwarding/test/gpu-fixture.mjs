/** Test-only GPU inspection; no pixel readback API is exposed by the receiver. */
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let executable;
export let displayAdapter = null;
/** Adapters without the software flag; a software rasterizer does not report video memory like a GPU. */
export let hardwareAdapters = [];
/** A hardware adapter other than displayAdapter, or null on a single-adapter host. */
export let otherAdapter = null;
if (process.platform === 'win32') {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-texture-inspector-'));
  after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid texture fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  executable = join(temporary, 'inspect.exe');
  const source = fileURLToPath(new URL('./texture-inspector.cc', import.meta.url));
  const build = spawnSync('cl', ['/nologo', '/std:c++17', '/EHsc', '/MD', source,
    `/Fo${temporary}/`, `/Fe${executable}`, '/link', 'd3d11.lib', 'dxgi.lib'],
  { cwd: temporary, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const adapter = spawnSync(executable, ['adapter'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(adapter.error, undefined, String(adapter.error));
  assert.equal(adapter.signal, null, adapter.stderr);
  assert.equal(adapter.status, 0, adapter.stderr);
  assert.match(adapter.stdout, /^[0-9a-f]+:[0-9a-f]+$/);
  displayAdapter = adapter.stdout;
  const adapters = spawnSync(executable, ['adapters'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(adapters.status, 0, adapters.stderr);
  hardwareAdapters = adapters.stdout.split(/\r?\n/).filter(line => line !== '');
  otherAdapter = hardwareAdapters.find(adapter => adapter !== displayAdapter) ?? null;
}

/** Read a Windows texture while the test retains its frame lease. */
export function readSharedFrame(frame) {
  assert.equal(frame.transport, 'shared-texture');
  assert.ok(executable, 'Texture pixel inspection requires Windows');
  const result = spawnSync(executable, ['read', String(process.pid), String(frame.handle.readBigUInt64LE())], {
    timeout: 15000, windowsHide: true, maxBuffer: frame.width * frame.height * 4 + 65536,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr?.toString());
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stdout.length, frame.width * frame.height * 4);
  return result.stdout;
}
