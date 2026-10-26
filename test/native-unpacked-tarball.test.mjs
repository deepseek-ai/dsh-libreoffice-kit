import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { corePatchFiles } from '../engine/native/core-patches.mjs';
import { readCoreSource } from '../engine/core-source.mjs';
import { root } from '../scripts/platform-matrix.mjs';

const patch = 'engine/native/patches/0092-unpacked-tarball-version-directory.patch';
const coreFile = 'solenv/gbuild/UnpackedTarball.mk';
const tarballs = ['dragonbox', ...Array.from({ length: 15 }, (_, index) => `dependency-${index}`)];
// Only supply target locations and macro instantiation. Recipes and dependency
// edges come from the pinned excerpt, with the production patch applied by Git.
const makefile = `
SHELL := /bin/sh
gb_Helper_PHONY := force
.PHONY: force
gb_UnpackedTarball_get_final_target = $(WORKDIR)/UnpackedTarball/$(1).update
gb_UnpackedTarball_get_target = $(WORKDIR)/UnpackedTarball/$(1).done
gb_UnpackedTarball_get_version_target = $(WORKDIR)/UnpackedTarball/$(1).version
gb_UnpackedTarball_get_preparation_target = $(WORKDIR)/UnpackedTarball/$(1).prepare
include ${coreFile}
$(foreach name,${tarballs.join(' ')},$(eval $(call gb_UnpackedTarball_UnpackedTarball_internal,$(name))))
`;

function command(file, args, cwd) {
  // Do not inherit a parent Make jobserver, injected makefiles or command flags.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['MAKEFLAGS', 'MFLAGS', 'GNUMAKEFLAGS', 'MAKEFILES'].includes(key.toUpperCase())));
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

function applyPatch(directory, reverse = false) {
  const result = command('git', ['-c', 'core.autocrlf=false', 'apply', ...(reverse ? ['--reverse'] : []), join(root, patch)], directory);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function runMake(directory, workdir, jobs, tarball, suffix = 'version') {
  const targets = tarballs.map(name => `${workdir}/UnpackedTarball/${name}.${suffix}`);
  return command(process.platform === 'darwin' ? 'gmake' : 'make', [
    '--no-print-directory', '-rR', `-j${jobs}`, '-f', 'Makefile',
    `WORKDIR=${workdir}`, `UNPACKED_TARBALL=${tarball}`, ...targets,
  ], directory);
}

test('native UnpackedTarball patch orders version writers after directory creation', async t => {
  assert.ok(corePatchFiles().includes(patch), 'The native build must apply the directory dependency patch');
  const original = readFileSync(join(root, 'test/fixtures/core-unpacked-tarball.mk'), 'utf8').replaceAll('\r\n', '\n');
  assert.ok(original.startsWith(`# LibreOffice Core ${readCoreSource().revision}\n`), 'Refresh the excerpt when the Core pin changes');
  const directory = mkdtempSync(join(tmpdir(), 'kit-unpacked-tarball-'));
  t.after(() => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('kit-unpacked-tarball-'));
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });

  // Patch application and exact reversal are checked on every OS, without Core.
  const sourcePath = join(directory, coreFile);
  mkdirSync(dirname(sourcePath), { recursive: true });
  writeFileSync(sourcePath, original);
  applyPatch(directory);
  const patched = readFileSync(sourcePath, 'utf8');
  assert.notEqual(patched, original);
  applyPatch(directory, true);
  const reverted = readFileSync(sourcePath, 'utf8');
  assert.equal(reverted, original, 'The negative control must undo the actual production patch');

  // Like build-identity.test.mjs, require gmake on macOS and make on Linux.
  // Windows metadata CI has no guaranteed GNU Make/POSIX shell; do not install
  // dependencies or replace the original shell recipes with a JS simulation.
  await t.test('GNU Make behavior', { skip: process.platform === 'win32' && 'Requires GNU Make >= 4.2 and a POSIX shell' }, async t => {
    for (const workdir of ['workdir', 'workdir_for_build']) {
      for (const jobs of [1, 12]) {
        for (const [state, source] of Object.entries({ unpatched: original, patched, reverted })) {
          await t.test(`${state}: ${workdir}, -j${jobs}`, () => {
            const build = join(directory, `${state}-${workdir}-j${jobs}`);
            mkdirSync(join(build, dirname(coreFile)), { recursive: true });
            writeFileSync(join(build, coreFile), source);
            writeFileSync(join(build, 'Makefile'), makefile);
            assert.equal(existsSync(join(build, workdir)), false, 'Start without even the workdir parent');
            // Request version targets alone: no unrelated preparation/target
            // can accidentally create the shared directory for the old rules.
            const first = runMake(build, workdir, jobs, 'dragonbox-1.0.tar.xz');
            if (state !== 'patched') {
              assert.equal(first.status, 2, first.stdout + first.stderr);
              assert.match(first.stderr, /dragonbox\.version/);
              assert.equal(existsSync(join(build, workdir)), false, 'The original version rule has no mkdir dependency');
              return;
            }
            assert.equal(first.status, 0, first.stdout + first.stderr);
            const versions = tarballs.map(name => join(build, workdir, 'UnpackedTarball', `${name}.version`));
            const oldTime = new Date('2000-01-01T00:00:00Z');
            for (const version of versions) {
              assert.equal(readFileSync(version, 'utf8'), 'dragonbox-1.0.tar.xz');
              // A known old mtime catches rewrites without sleeps or assumptions
              // about filesystem timestamp resolution between rapid invocations.
              utimesSync(version, oldTime, oldTime);
            }
            const times = versions.map(version => statSync(version).mtimeMs);
            const unchanged = runMake(build, workdir, jobs, 'dragonbox-1.0.tar.xz');
            assert.equal(unchanged.status, 0, unchanged.stdout + unchanged.stderr);
            assert.deepEqual(versions.map(version => statSync(version).mtimeMs), times);
            const changed = runMake(build, workdir, jobs, 'dragonbox-2.0.tar.xz');
            assert.equal(changed.status, 0, changed.stdout + changed.stderr);
            for (const [index, version] of versions.entries()) {
              assert.equal(readFileSync(version, 'utf8'), 'dragonbox-2.0.tar.xz');
              assert.ok(statSync(version).mtimeMs > times[index], 'A changed tarball must update its version');
            }
            // Also exercise the real preparation -> version edge on a fresh tree.
            const prepareDir = `${workdir}-prepare`;
            const prepared = runMake(build, prepareDir, jobs, 'dragonbox-2.0.tar.xz', 'prepare');
            assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
            for (const name of tarballs) {
              assert.ok(existsSync(join(build, prepareDir, 'UnpackedTarball', `${name}.prepare`)));
              assert.equal(readFileSync(join(build, prepareDir, 'UnpackedTarball', `${name}.version`), 'utf8'), 'dragonbox-2.0.tar.xz');
            }
          });
        }
      }
    }
  });
});
