import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { renderSdkFiles, verifyRenderSdkBuildSources } from '../engine/native/render-sdk.mjs';
import { root } from '../scripts/platform-matrix.mjs';

test('SDK source receipts survive a checkout with Windows newline conversion enabled', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-sdk-checkout-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const git = args => execFileSync('git', args, { cwd: directory, stdio: 'pipe' });
  git(['init', '-q']);
  mkdirSync(join(directory, 'engine/native/render-sdk'), { recursive: true });
  copyFileSync(join(root, '.gitattributes'), join(directory, '.gitattributes'));
  const files = renderSdkFiles(root);
  for (const file of files) { mkdirSync(dirname(join(directory, file)), { recursive: true }); copyFileSync(join(root, file), join(directory, file)); }
  git(['-c', 'core.autocrlf=false', 'add', '.']);
  for (const file of files) writeFileSync(join(directory, file), 'replace on checkout');
  git(['-c', 'core.autocrlf=true', 'checkout-index', '--force', '--all']);
  assert.deepEqual(renderSdkFiles(directory), files);
  writeFileSync(join(directory, files[1]), 'changed SDK bytes');
  assert.throws(() => renderSdkFiles(directory), /SDK source hash differs/);
});


test('staging rejects a compiled SDK from a different source recipe', () => {
  const { files } = JSON.parse(readFileSync(join(root, 'engine/native/render-sdk/receipt.json'), 'utf8'));
  const sources = { 'scripts/build-webgpu.mjs': files['scripts/build-webgpu.mjs'], 'src/webgpu.cc': files['src/webgpu.cc'] };
  assert.doesNotThrow(() => verifyRenderSdkBuildSources(root, { sources }));
  assert.throws(() => verifyRenderSdkBuildSources(root, {}), /no SDK source hashes/);
  assert.throws(() => verifyRenderSdkBuildSources(root, { sources: {} }), /no SDK source hashes/);
  assert.throws(() => verifyRenderSdkBuildSources(root, { sources: { ...sources, 'src/webgpu.cc': '0'.repeat(64) } }), /SDK source differs: src\/webgpu.cc/);
  assert.throws(() => verifyRenderSdkBuildSources(root, { sources: { ...sources, 'foreign.cc': '0'.repeat(64) } }), /SDK source differs: foreign.cc/);
});
