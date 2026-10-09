/** Release staging distinguishes SDK source edits from generated engine payload receipts. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { frameForwardingSourceIdentity } from '../scripts/source-identity.mjs';

test('release source identity rejects different HEADs and SDK edits while allowing generated engine receipts', t => {
  const root = mkdtempSync(join(tmpdir(), 'kit-render-source-identity-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const sdk = join(root, 'packages/frame-forwarding'), entry = join(root, 'packages/entry'), engine = join(root, 'packages/win32-x64');
  for (const directory of [sdk, entry, engine]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(sdk, 'producer.cc'), 'source\n');
  writeFileSync(join(entry, 'package.json'), '{"version":"0.2.0-alpha4"}\n');
  writeFileSync(join(engine, 'prebuilds.json'), '{"qualification":"planned"}\n');
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
  const head = git(['rev-parse', 'HEAD']);
  assert.deepEqual(frameForwardingSourceIdentity(sdk, { requireClean: true, expectedCommit: head, environment: { GITHUB_SHA: head } }),
    { sourceCommit: head, sourceDirty: false });
  assert.throws(() => frameForwardingSourceIdentity(sdk, { expectedCommit: 'a'.repeat(40), environment: {} }), /differs from HEAD/);
  assert.throws(() => frameForwardingSourceIdentity(sdk, { environment: { GITHUB_SHA: 'a'.repeat(40) } }), /differs from HEAD/);
  writeFileSync(join(engine, 'prebuilds.json'), '{"qualification":"built"}\n');
  assert.equal(frameForwardingSourceIdentity(sdk, { requireClean: true, environment: {} }).sourceDirty, false);
  writeFileSync(join(sdk, 'producer.cc'), 'modified source\n');
  assert.equal(frameForwardingSourceIdentity(sdk, { environment: {} }).sourceDirty, true);
  assert.throws(() => frameForwardingSourceIdentity(sdk, { requireClean: true, environment: {} }), /requires clean SDK sources/);
  git(['checkout', '--', 'packages/frame-forwarding/producer.cc']);
  writeFileSync(join(entry, 'package.json'), '{"version":"other"}\n');
  assert.throws(() => frameForwardingSourceIdentity(sdk, { requireClean: true, environment: {} }), /requires clean SDK sources/);
});
