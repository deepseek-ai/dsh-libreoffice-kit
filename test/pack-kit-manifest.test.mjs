import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { hooks } from '../.pnpmfile.mjs';
import { packKitManifest } from '../scripts/pack-kit-manifest.mjs';
import { kitManifest, root, wasmName } from '../scripts/platform-matrix.mjs';
import { engineVersion } from '../scripts/platform-matrix.mjs';
import { engineFamilyVersion, verifyKitMetadata } from '../scripts/verify-kit.mjs';

function resolvedManifest() {
  const manifest = structuredClone(kitManifest());
  for (const name of Object.keys(manifest.optionalDependencies).filter(name => name !== 'koffi')) manifest.optionalDependencies[name] = engineVersion(name.slice('@deepseek-ai/libreoffice-kit-'.length));
  return manifest;
}

test('pnpm packs exact engine versions for prepared local archives and keeps development manifests unchanged', () => {
  const manifest = resolvedManifest();
  const before = structuredClone(manifest);
  const packed = packKitManifest(manifest);
  for (const name of Object.keys(manifest.optionalDependencies).filter(name => name !== 'koffi')) {
    assert.equal(packed.optionalDependencies[name], engineVersion(name.slice('@deepseek-ai/libreoffice-kit-'.length)));
  }
  assert.equal(packed.dependencies.fflate, manifest.dependencies.fflate);
  assert.deepEqual(manifest, before);
  assert.equal(kitManifest().optionalDependencies[wasmName], undefined);
  assert.equal(verifyKitMetadata(packed, true), packed);
});

test('packing rejects stale engine versions, an altered native target set, and any WASM dependency', () => {
  for (const field of ['optionalDependencies', 'dependencies']) for (const version of [engineVersion('wasm'), '0.0.0']) {
    const wasm = resolvedManifest();
    wasm[field][wasmName] = version;
    assert.throws(() => packKitManifest(wasm), /WASM engine must not be an adapter dependency/);
  }
  const native = resolvedManifest();
  native.optionalDependencies[Object.keys(native.optionalDependencies)[0]] = '0.0.0';
  assert.throws(() => packKitManifest(native), /declared platform version/);
  const missing = resolvedManifest();
  delete missing.optionalDependencies[Object.keys(missing.optionalDependencies)[0]];
  assert.throws(() => packKitManifest(missing), /Optional dependency matrix/);
});

test('the workspace enables the narrow pack hook and unrelated packages retain their dependencies', () => {
  assert.equal(hooks.beforePacking, packKitManifest);
  assert.match(readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8'), /^pnpmfile: \.pnpmfile\.mjs$/m);
  const other = { name: '@deepseek-ai/dsh-unrelated', dependencies: { [wasmName]: '0.1.1' } };
  assert.equal(packKitManifest(other), other);
});
