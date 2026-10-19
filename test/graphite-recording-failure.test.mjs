import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../scripts/platform-matrix.mjs';

test('Graphite rejects failed recordings and device errors before reporting submission success', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-graphite-flush-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const source = readFileSync(join(root, 'engine/native/graphite.cxx'), 'utf8').replaceAll('\r\n', '\n');
  const start = source.indexOf('bool flush(bool wait) {');
  const end = source.indexOf('\nsk_sp<SkImage> rasterImage', start);
  assert.ok(start >= 0 && end > start, 'The complete recording submission function must be present');
  const errorStart = source.indexOf('void deviceError(const char* message) {');
  const errorEnd = source.indexOf('\nvoid deviceLost(', errorStart);
  assert.ok(errorStart >= 0 && errorEnd > errorStart);
  const lostEnd = source.indexOf('\nvoid retireLostDevice', errorEnd);
  const shutdownStart = source.indexOf('void shutdown() {');
  const shutdownEnd = source.indexOf('\nbool enabled()', shutdownStart);
  assert.ok(lostEnd > errorEnd && shutdownStart >= 0 && shutdownEnd > shutdownStart);
  const probe = readFileSync(join(root, 'test/fixtures/graphite-flush-probe.cxx'), 'utf8');
  const file = join(directory, 'probe.cxx');
  const executable = join(directory, process.platform === 'win32' ? 'probe.exe' : 'probe');
  writeFileSync(file, probe.replace('// FLUSH_FUNCTION', source.slice(start, end))
    .replace('// DEVICE_ERROR_FUNCTION', source.slice(errorStart, errorEnd))
    .replace('// DEVICE_LOST_FUNCTION', source.slice(errorEnd, lostEnd))
    .replace('// SHUTDOWN_FUNCTION', source.slice(shutdownStart, shutdownEnd)));
  const options = { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 60_000 };
  const compile = process.platform === 'win32'
    ? spawnSync('cl.exe', ['/nologo', '/std:c++17', '/EHsc', file, `/Fe:${executable}`], options)
    : spawnSync('c++', ['-std=c++17', file, '-o', executable], options);
  assert.ifError(compile.error);
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
  const run = spawnSync(executable, [], options);
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
