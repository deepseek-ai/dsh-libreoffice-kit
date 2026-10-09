import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../scripts/platform-matrix.mjs';

test('WebGPU handoff skips the Windows completion wait and quarantines failed access', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-webgpu-handoff-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const source = readFileSync(join(root, 'packages/frame-forwarding/src/webgpu.cc'), 'utf8').replaceAll('\r\n', '\n');
  const start = source.indexOf('bool finish(DshWebGPUFrame* frame,');
  const end = source.indexOf('\n}\n}', start);
  assert.ok(start >= 0 && end > start, 'The complete handoff function must be present');
  const finish = source.slice(start, end + 2);
  const probe = readFileSync(join(root, 'test/fixtures/webgpu-handoff-probe.cxx'), 'utf8');
  for (const platform of ['windows', 'macos']) {
    const file = join(directory, `${platform}.cxx`);
    const executable = join(directory, `${platform}${process.platform === 'win32' ? '.exe' : ''}`);
    writeFileSync(file, probe.replace('// HANDOFF_PLATFORM', platform === 'windows' ? '#define _WIN32 1' : '#undef _WIN32')
      .replace('// HANDOFF_FUNCTION', finish));
    const options = { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 60_000 };
    const compile = process.platform === 'win32'
      ? spawnSync('cl.exe', ['/nologo', '/std:c++17', '/EHsc', file, `/Fe:${executable}`], options)
      : spawnSync('c++', ['-std=c++17', file, '-o', executable], options);
    assert.ifError(compile.error);
    assert.equal(compile.signal, null);
    assert.equal(compile.status, 0, compile.stdout + compile.stderr);
    const run = spawnSync(executable, [], options);
    assert.ifError(run.error);
    assert.equal(run.signal, null);
    assert.equal(run.status, 0, `${platform}: ${run.stdout}${run.stderr}`);
  }
});
