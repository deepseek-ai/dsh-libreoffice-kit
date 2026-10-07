/** Real npm installs exercise lifecycle scripts, platform selection and SDK omission. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { npmFixture } from './archive-fixture.mjs';
import { installOffline } from '../scripts/install-offline.mjs';

test('offline installation runs scripts without compilers and preserves optional packages', t => {
  const work = mkdtempSync(join(tmpdir(), 'kit-normal~install %-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const pack = (name, fields = {}, files = {}) => {
    const manifest = { name, version: '1.0.0', ...fields }, file = join(work, `${name}.tgz`);
    writeFileSync(file, npmFixture(manifest, files));
    return { name, manifest, file };
  };
  const required = pack('required-runtime', { scripts: { install: 'node install.cjs' } }, {
    'package/install.cjs': `const assert = require('node:assert/strict');
      for (const compiler of ['cmake', 'cc', 'clang', 'cl'])
        assert.equal(require('node:child_process').spawnSync(compiler, ['--version']).error?.code, 'ENOENT');
      require('node:fs').writeFileSync('installed.json', JSON.stringify({ scripts: true, compilers: false }));`,
  });
  const engine = pack('optional-engine', { os: [process.platform], cpu: [process.arch] });
  const foreign = pack('foreign-engine', { os: [process.platform === 'win32' ? 'darwin' : 'win32'] });
  const adapter = pack('test-adapter', { dependencies: { 'required-runtime': '1.0.0' },
    optionalDependencies: { 'optional-engine': '1.0.0', 'foreign-engine': '1.0.0' } });
  for (const omitOptional of [false, true]) {
    const consumer = join(work, omitOptional ? 'sdk' : 'normal');
    installOffline(consumer, adapter, [required, engine, foreign], work, { omitOptional });
    const manifest = JSON.parse(readFileSync(join(consumer, 'package.json')));
    assert.deepEqual(Object.keys(manifest.dependencies), ['test-adapter']);
    const module = name => join(consumer, 'node_modules', name);
    assert.deepEqual(JSON.parse(readFileSync(join(module('required-runtime'), 'installed.json'))), { scripts: true, compilers: false });
    assert.equal(existsSync(module('optional-engine')), !omitOptional);
    assert.equal(existsSync(module('foreign-engine')), false);
  }
  const failing = pack('broken-runtime', { scripts: { install: 'node -e "process.exit(17)"' } });
  const broken = pack('broken-adapter', { dependencies: { 'broken-runtime': '1.0.0' } });
  assert.throws(() => installOffline(join(work, 'failed'), broken, [failing], work), /exited 17|code 17/);
});
