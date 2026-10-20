import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { corePatchFiles } from '../engine/native/core-patches.mjs';
import { readCoreSource } from '../engine/core-source.mjs';
import { root } from '../scripts/platform-matrix.mjs';

const patch = 'engine/native/patches/0020-avmedia-win-callback-lifetime.patch';

function command(file, args, cwd) {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

/** Compile the callback definitions from the applied Core patch against interface substitutes. */
function callbackDefinitions(header, source) {
  const start = header.indexOf('class MediaPlayerCallback final');
  const end = header.indexOf('\ntypedef ::cppu', start);
  assert.ok(start >= 0 && end > start);
  const methods = ['STDMETHODIMP MediaPlayerCallback::QueryInterface', 'ULONG MediaPlayerCallback::AddRef',
    'ULONG MediaPlayerCallback::Release', 'void MediaPlayerCallback::OnMediaPlayerEvent',
    'void MediaPlayerCallback::detachOwner'].map(signature => {
    const first = source.indexOf(signature);
    const last = source.indexOf('\n}\n', first);
    assert.ok(first >= 0 && last > first, signature);
    return source.slice(first, last + 3);
  });
  return [header.slice(start, end), ...methods].join('\n');
}

test('MFPlay callbacks retain their own identity after the UNO owner detaches', t => {
  assert.ok(corePatchFiles().includes(patch));
  const directory = mkdtempSync(join(tmpdir(), 'kit-media-callback-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  for (const name of ['player.hxx', 'player.cxx']) {
    const excerpt = readFileSync(join(root, 'test/fixtures', `core-media-${name}`), 'utf8');
    assert.ok(excerpt.startsWith(`// LibreOffice Core ${readCoreSource().revision}\n`));
    const output = join(directory, 'avmedia/source/win', name);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, excerpt);
  }
  const applied = command('git', ['-c', 'core.autocrlf=false', 'apply', join(root, patch)], directory);
  assert.equal(applied.status, 0, applied.stderr);
  const definitions = callbackDefinitions(
    readFileSync(join(directory, 'avmedia/source/win/player.hxx'), 'utf8'),
    readFileSync(join(directory, 'avmedia/source/win/player.cxx'), 'utf8'));
  writeFileSync(join(directory, 'callback.inc'), definitions);
  writeFileSync(join(directory, 'probe.cxx'), readFileSync(join(root, 'test/fixtures/media-callback-probe.cxx')));
  const executable = join(directory, process.platform === 'win32' ? 'probe.exe' : 'probe');
  const compile = process.platform === 'win32'
    ? command('cl.exe', ['/nologo', '/std:c++20', '/EHsc', 'probe.cxx', '/Fe:probe.exe'], directory)
    : command('c++', ['-std=c++20', 'probe.cxx', '-o', executable], directory);
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
  for (const scenario of ['owner-first', 'player-first', 'creation-failed', 'interfaces']) {
    const result = command(executable, [scenario], directory);
    assert.equal(result.status, 0, `${scenario}: ${result.stdout}${result.stderr}`);
  }
});
