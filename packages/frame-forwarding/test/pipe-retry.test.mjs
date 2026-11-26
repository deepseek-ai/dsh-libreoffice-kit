import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Windows producer retries briefly absent and busy pipe instances and verifies the server PID', {
  skip: process.platform !== 'win32',
}, async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'kit-pipe-retry-'));
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const executable = join(temporary, 'pipe-retry.exe');
  const root = fileURLToPath(new URL('../', import.meta.url));
  function run(command, args, timeout) {
    const result = spawnSync(command, args, { cwd: temporary, encoding: 'utf8', timeout, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stdout + result.stderr);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  run('cl', ['/nologo', '/std:c++17', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602', `/I${join(root, 'include')}`,
    join(root, 'test/backlog-pipe-retry.cc'), `/Fe${executable}`, '/link', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib'], 120000);
  run(executable, [], 20000);
});
