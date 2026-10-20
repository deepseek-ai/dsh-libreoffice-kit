/** Real GPU regression for relay import identity and allocation retirement. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('relay imports reuse only the same NT object and retire without releasing pending copies',
  { skip: process.platform !== 'win32', timeout: 60000 }, async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'dsh-readback-import-'));
    try {
      const executable = join(temporary, 'readback-import.exe');
      const build = spawnSync('cl', ['/nologo', '/std:c++17', '/EHsc', '/MD', '/Iinclude', '/Isrc',
        'test/readback-import.cc', `/Fo${temporary}/`, `/Fe${executable}`, '/link',
        'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib'],
      { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 30000, windowsHide: true });
      assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
      assert.equal(build.status, 0, build.stdout + build.stderr);
      const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      assert.equal(run.error, undefined, `${run.error}\n${run.stdout}\n${run.stderr}`);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stdout, /retirement: passed/);
    } finally { await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  });
