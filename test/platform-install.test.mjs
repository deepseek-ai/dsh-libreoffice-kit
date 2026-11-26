import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { npmFixture } from './archive-fixture.mjs';
import { kitManifest, packageMatrix, wasmName } from '../scripts/platform-matrix.mjs';
import { npm } from '../scripts/pack-utils.mjs';

/**
 * Install the adapter, with its real engine optional dependencies, for one simulated host.
 * Tiny package archives exercise npm's real OS/CPU/libc selection without engine binaries or registry access.
 * @returns the consumer directory and every engine package, declared or not, including WASM.
 */
function install(t, { os, cpu, libc }, direct = []) {
  const work = mkdtempSync(join(tmpdir(), 'kit-platform-install-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const entry = kitManifest();
  const engines = packageMatrix();
  const archives = {};
  for (const { manifest, prebuild } of engines) {
    const archive = join(work, `${prebuild.platform}.tgz`);
    writeFileSync(archive, npmFixture(manifest));
    archives[manifest.name] = `file:${archive}`;
  }
  // The fixture adapter keeps exactly the entry's engine optional dependencies; koffi alone needs the registry.
  const names = Object.keys(entry.optionalDependencies).filter(name => name !== 'koffi');
  assert.ok(names.every(name => archives[name]), 'Every adapter optional dependency is a declared engine package');
  const optionalDependencies = Object.fromEntries(names.map(name => [name, archives[name]]));
  const adapter = join(work, 'adapter.tgz');
  writeFileSync(adapter, npmFixture({ ...entry, dependencies: {}, optionalDependencies }));
  const consumer = join(work, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true,
    dependencies: { [entry.name]: `file:${adapter}`, ...Object.fromEntries(direct.map(name => [name, archives[name]])) } }));
  npm(['install', '--offline', '--ignore-scripts', '--package-lock=false', `--os=${os}`, `--cpu=${cpu}`,
    ...(libc ? [`--libc=${libc}`] : [])], consumer, work);
  return { consumer, engines };
}

/** Assert that exactly the expected engine packages, and no other engine, were installed. */
function assertInstalled({ consumer, engines }, expected) {
  for (const { manifest, prebuild } of engines)
    assert.equal(existsSync(join(consumer, 'node_modules', manifest.name, 'package.json')), expected.includes(prebuild.platform), manifest.name);
}

// A default installation downloads at most one engine: the matching declared native one, else nothing.
for (const [os, cpu, libc, expected] of [
  ['darwin', 'arm64', undefined, 'darwin-arm64'], ['darwin', 'x64', undefined, 'darwin-x64'],
  ['win32', 'arm64', undefined, 'win32-arm64'], ['win32', 'x64', undefined, 'win32-x64'],
  ['linux', 'x64', 'glibc', 'linux-x64-glibc'], ['linux', 'x64', 'musl', 'none'],
  ['linux', 'arm64', 'glibc', 'linux-arm64-glibc'], ['linux', 'arm64', 'musl', 'none'], ['linux', 'arm', 'glibc', 'none'],
  ['freebsd', 'x64', undefined, 'none'], ['win32', 'ia32', undefined, 'none'],
]) test(`npm installs ${expected === 'none' ? 'no engine' : `only ${expected}`} for ${os}/${cpu}${libc ? `/${libc}` : ''}`, t => {
  assertInstalled(install(t, { os, cpu, libc }), expected === 'none' ? [] : [expected]);
});

// WASM is opt-in on every host: a consumer that depends on it receives it, without --force, beside any native default.
for (const [os, cpu, libc, native] of [
  ['linux', 'x64', 'musl', undefined], ['darwin', 'arm64', undefined, 'darwin-arm64'],
  ['linux', 'x64', 'glibc', 'linux-x64-glibc'], ['linux', 'arm64', 'glibc', 'linux-arm64-glibc'],
  ['win32', 'ia32', undefined, undefined],
]) test(`npm installs explicitly requested WASM${native ? ` beside ${native}` : ''} for ${os}/${cpu}${libc ? `/${libc}` : ''}`, t => {
  assertInstalled(install(t, { os, cpu, libc }, [wasmName]), [...(native ? [native] : []), 'wasm']);
});
