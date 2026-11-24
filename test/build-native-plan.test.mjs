import assert from 'node:assert/strict';
import test from 'node:test';
import { candidateArtifacts, planEngineBuilds, planSummary } from '../scripts/build-native-plan.mjs';
import { hostQualificationOptions } from '../scripts/verify-release-host.mjs';
import { targets as sdkTargets } from '../packages/frame-forwarding/scripts/metadata.mjs';

const hosts = {
  'darwin-arm64': { runner: 'mac', arch: 'arm64', cross: '' },
  'darwin-x64': { runner: 'mac', arch: 'x64', cross: '--cross' },
  'linux-arm64-glibc': { runner: 'linux-arm', arch: 'arm64', container: 'manylinux_2_28' },
  'linux-x64-glibc': { runner: 'linux-x64', arch: 'x64', container: 'manylinux_2_28' },
  'win32-arm64': { runner: 'windows', arch: 'arm64', cross: '--cross', msvc: 'amd64_arm64' },
  'win32-x64': { runner: 'windows', arch: 'x64', cross: '', msvc: 'x64' },
  wasm: { runner: 'wasm' },
};

test('an empty selection builds every declared target and no undeclared recipe', () => {
  const plan = planEngineBuilds('', hosts);
  assert.deepEqual(plan.planned.map(row => row.platform).sort(),
    ['darwin-arm64', 'darwin-x64', 'linux-x64-glibc', 'wasm', 'win32-arm64', 'win32-x64']);
  assert.ok(plan.planned.every(row => row.declared));
  assert.deepEqual(plan.native.map(row => row.platform).sort(), ['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']);
  assert.deepEqual(plan.linux, [{ platform: 'linux-x64-glibc', ...hosts['linux-x64-glibc'], declared: true }]);
  assert.equal(plan.wasm.runner, 'wasm');
});

test('an explicit selection may add an undeclared development recipe and marks it', () => {
  const plan = planEngineBuilds(' linux-arm64-glibc ', hosts);
  assert.deepEqual(plan.planned, [{ platform: 'linux-arm64-glibc', ...hosts['linux-arm64-glibc'], declared: false }]);
  assert.deepEqual(plan.native, []);
  assert.equal(plan.linux.length, 1);
  assert.equal(plan.wasm, undefined);
  assert.match(planSummary(plan).join('\n'), /`linux-arm64-glibc` on `linux-arm` in `manylinux_2_28` \(undeclared development target/);
  const mixed = planEngineBuilds('wasm,linux-x64-glibc,darwin-x64', hosts);
  assert.deepEqual(mixed.planned.map(row => row.platform).sort(), ['darwin-x64', 'linux-x64-glibc', 'wasm']);
  assert.doesNotMatch(planSummary(mixed).join('\n'), /undeclared/);
});

test('unknown targets and missing runner families fail the plan', () => {
  assert.throws(() => planEngineBuilds('freebsd-x64', hosts), /Unknown build target: freebsd-x64/);
  assert.throws(() => planEngineBuilds('linux-x64-musl', hosts), /Unknown build target/);
  const { 'linux-x64-glibc': _declared, ...withoutDeclared } = hosts;
  assert.throws(() => planEngineBuilds('wasm', withoutDeclared), /declared target linux-x64-glibc/);
  const { 'linux-arm64-glibc': _development, ...withoutDevelopment } = hosts;
  assert.doesNotThrow(() => planEngineBuilds('', withoutDevelopment));
  assert.throws(() => planEngineBuilds('linux-arm64-glibc', withoutDevelopment), /development target linux-arm64-glibc/);
});

test('candidates require payloads for declared targets and SDK prebuilds for SDK platforms only', () => {
  const artifacts = candidateArtifacts();
  assert.deepEqual(artifacts.payloads.sort(), ['darwin-arm64', 'darwin-x64', 'linux-x64-glibc', 'wasm', 'win32-arm64', 'win32-x64']
    .map(platform => `core-payload-${platform}`));
  assert.deepEqual(artifacts.sdkPrebuilds, sdkTargets.map(platform => `sdk-prebuild-${platform}`));
  assert.ok(!artifacts.sdkPrebuilds.includes('sdk-prebuild-linux-x64-glibc'));
  assert.ok(!artifacts.payloads.includes('core-payload-linux-arm64-glibc'));
  assert.deepEqual(artifacts.native.sort(), ['darwin-arm64', 'darwin-x64', 'linux-x64-glibc', 'win32-arm64', 'win32-x64']);
  assert.throws(() => candidateArtifacts(['darwin-arm64', 'wasm']), /SDK platform darwin-x64 is not a declared engine target/);
});

test('host qualification runs the SDK lifecycle only on SDK platforms', () => {
  assert.deepEqual(hostQualificationOptions('wasm'), { wasmOnly: true });
  for (const platform of sdkTargets)
    assert.deepEqual(hostQualificationOptions(platform), { nativeOnly: true, wasmOnly: false, frameForwardingLifecycle: true });
  for (const platform of ['linux-x64-glibc', 'linux-arm64-glibc'])
    assert.deepEqual(hostQualificationOptions(platform), { nativeOnly: true, wasmOnly: false, frameForwardingLifecycle: false });
});
