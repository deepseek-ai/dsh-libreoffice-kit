import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enginePrefix, hostTarget } from '../scripts/platform-matrix.mjs';
import { sha256 } from '../scripts/verify-artifacts.mjs';
import { verifyPackedInstall } from '../scripts/verify-packed-install.mjs';
import { targets as sdkTargets } from '../packages/frame-forwarding/scripts/metadata.mjs';

const platform = hostTarget();
const wasmQualifiable = !['darwin', 'win32'].includes(process.platform);
function fixture(t, platforms, packages) {
  const directory = mkdtempSync(join(tmpdir(), 'libreoffice-install-options-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const records = packages.map(value => {
    const file = `${value}.tgz`;
    writeFileSync(join(directory, file), `untrusted archive for ${value}`);
    return { name: `${enginePrefix}-${value}`, version: '0.1.1', platform: value, file, sha256: sha256(join(directory, file)) };
  });
  const manifest = { schemaVersion: 1, platforms, packages: records, dependencies: [] };
  writeFileSync(join(directory, 'release.json'), JSON.stringify(manifest));
  return { directory, manifest };
}

test('expecting WASM retains the matching native installation requirement', { skip: !platform || !wasmQualifiable }, t => {
  const absent = fixture(t, ['wasm'], ['wasm']);
  assert.throws(() => verifyPackedInstall(absent.directory, { wasmOnly: false, nativeOnly: false, expectedBackend: 'wasm' }), /Release lacks host package/);
  const incomplete = fixture(t, [platform, 'wasm'], ['wasm']);
  assert.throws(() => verifyPackedInstall(incomplete.directory, { wasmOnly: false, nativeOnly: false, expectedBackend: 'wasm' }), /omits an installed engine/);
});

test('expecting WASM still verifies the installed native tarball checksum', { skip: !platform || !wasmQualifiable }, t => {
  const { directory } = fixture(t, [platform, 'wasm'], ['wasm', platform]);
  writeFileSync(join(directory, `${platform}.tgz`), 'modified native archive');
  assert.throws(() => verifyPackedInstall(directory, { wasmOnly: false, nativeOnly: false, expectedBackend: 'wasm' }), /Tarball checksum mismatch/);
});

test('macOS and Windows reject qualification modes that need an installed WASM package', { skip: wasmQualifiable }, t => {
  const { directory } = fixture(t, [platform, 'wasm'], ['wasm', platform]);
  for (const options of [{ wasmOnly: true }, { wasmOnly: false, nativeOnly: false }])
    assert.throws(() => verifyPackedInstall(directory, options), /macOS and Windows qualify only their native engine/);
});

test('hosts without a frame-forwarding prebuild reject the SDK lifecycle before installing', { skip: !platform || sdkTargets.includes(platform) }, t => {
  const { directory } = fixture(t, [platform, 'wasm'], ['wasm', platform]);
  writeFileSync(join(directory, `${platform}.tgz`), 'modified native archive');
  assert.throws(() => verifyPackedInstall(directory, { nativeOnly: true, wasmOnly: false, frameForwardingLifecycle: true }),
    new RegExp(`frame-forwarding SDK has no prebuild for ${platform}`));
  assert.throws(() => verifyPackedInstall(directory, { wasmOnly: true, frameForwardingLifecycle: true }), /no prebuild for WASM/);
  // Without the lifecycle request the rehearsal proceeds to the archive checks.
  assert.throws(() => verifyPackedInstall(directory, { nativeOnly: true, wasmOnly: false }), /Tarball checksum mismatch/);
});
