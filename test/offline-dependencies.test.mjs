import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dependencySupportsHost, packDependencies } from '../scripts/pack-dependencies.mjs';
import { kitDirectory } from '../scripts/platform-matrix.mjs';
import { run } from '../scripts/pack-utils.mjs';
import { npmFixture } from './archive-fixture.mjs';
import { installOffline } from '../scripts/install-offline.mjs';

test('offline dependency selection honors npm OS and CPU exclusions', () => {
  assert.equal(dependencySupportsHost({}, 'win32', 'arm64'), true);
  assert.equal(dependencySupportsHost({ os: ['!win32'] }, 'win32', 'x64'), false);
  assert.equal(dependencySupportsHost({ os: ['!win32'] }, 'darwin', 'x64'), true);
  assert.equal(dependencySupportsHost({ os: ['any'], cpu: ['x64', '!arm64'] }, 'linux', 'arm64'), false);
  assert.equal(dependencySupportsHost({ os: ['darwin'], cpu: ['arm64'] }, 'darwin', 'x64'), false);
  assert.equal(dependencySupportsHost({ os: ['darwin'], cpu: ['arm64'] }, 'darwin', 'arm64'), true);
});

test('one portable closure installs Koffi offline without foreign platform binaries', t => {
  const work = mkdtempSync(join(tmpdir(), 'kit-offline-dependencies-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const records = packDependencies(kitDirectory(), join(work, 'dependencies'), work);
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const arch of ['x64', 'arm64']) {
      const binaries = records.filter(record => record.name.startsWith('@koromix/koffi-')
        && dependencySupportsHost(record, platform, arch));
      assert.deepEqual(binaries.map(record => record.name), [`@koromix/koffi-${platform}-${arch}`],
        'Install dependencies with the workspace supportedArchitectures before packing');
    }
  }
  const consumer = join(work, 'consumer');
  const manifest = { name: 'koffi-consumer', version: '1.0.0', optionalDependencies: { koffi: '3.1.1' } };
  const file = join(work, 'adapter.tgz');
  writeFileSync(file, npmFixture(manifest));
  const archives = records.map(record => ({ ...record, file: join(work, record.file) }));
  installOffline(consumer, { manifest, file }, archives, work);
  const sdk = join(work, 'sdk');
  installOffline(sdk, { manifest, file }, archives, work, { omitOptional: true });
  assert.equal(existsSync(join(sdk, 'node_modules/koffi')), false);
  assert.equal(run(process.execPath, ['--no-global-search-paths', '-e',
    'const koffi = require("koffi"); if (typeof koffi.load !== "function") process.exit(1); console.log(koffi.version);'],
  { cwd: consumer, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } }).trim(), '3.1.1');
});
