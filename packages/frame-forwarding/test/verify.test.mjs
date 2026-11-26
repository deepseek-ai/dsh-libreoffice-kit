/** Package gates reject incomplete, mismatched, or modified release payloads without native execution. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSources, sdkRoot, targets } from '../scripts/metadata.mjs';
import { verifyFrameForwardingPackage, verifyFrameForwardingPrebuilds } from '../verify.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function object(target, addon = false) {
  const bytes = Buffer.alloc(128);
  if (target.startsWith('darwin-')) {
    bytes.writeUInt32LE(0xfeedfacf); bytes.writeUInt32LE(target.endsWith('arm64') ? 0x100000c : 0x1000007, 4);
  } else if (addon) {
    bytes.writeUInt16LE(0x5a4d); bytes.writeUInt32LE(64, 0x3c); bytes.writeUInt32LE(0x4550, 64);
    bytes.writeUInt16LE(target.endsWith('arm64') ? 0xaa64 : 0x8664, 68);
  } else bytes.writeUInt16LE(target.endsWith('arm64') ? 0xaa64 : 0x8664);
  return bytes;
}
function archive(target) {
  const bytes = object(target), header = Buffer.alloc(60, ' ');
  header.write('producer.o/'); header.write(String(bytes.length), 48); header.write('`\n', 58);
  return Buffer.concat([Buffer.from('!<arch>\n'), header, bytes]);
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'kit-render-verify-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  for (const file of buildSources) {
    const path = join(directory, file); await mkdir(join(path, '..'), { recursive: true }); await cp(join(sdkRoot, file), path);
  }
  const sdk = JSON.parse(await readFile(join(directory, 'sdk.json'), 'utf8'));
  const sources = Object.fromEntries(await Promise.all(buildSources.map(async file => [file, hash(await readFile(join(directory, file)))])));
  for (const target of targets) {
    const output = join(directory, 'prebuilds', target); await mkdir(output, { recursive: true });
    const files = { 'frame-forwarding.node': object(target, true), [target.startsWith('win32-') ? 'dsh_frame_forwarding_sdk.lib' : 'libdsh_frame_forwarding_sdk.a']: archive(target) };
    for (const [file, bytes] of Object.entries(files)) await writeFile(join(output, file), bytes);
    await writeFile(join(output, 'manifest.json'), JSON.stringify({ version: sdk.version, protocolVersion: 2, capabilities: ['transferable-tx', 'producer-local-handles'],
      sourceCommit: 'a'.repeat(40), sourceDirty: false, platform: target, sources, files: Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, hash(bytes)])) }));
  }
  return { directory, version: sdk.version };
}
async function receipt(directory, target, change) {
  const path = join(directory, 'prebuilds', target, 'manifest.json');
  const value = JSON.parse(await readFile(path, 'utf8')); change(value); await writeFile(path, JSON.stringify(value));
}

test('a complete four-target package has one source, protocol, and Kit version', async t => {
  const { directory, version } = await fixture(t);
  assert.deepEqual(await verifyFrameForwardingPrebuilds(directory, { version, sourceCommit: 'a'.repeat(40) }),
    { version, protocolVersion: 2, capabilities: ['transferable-tx', 'producer-local-handles'], sourceCommit: 'a'.repeat(40) });
});
for (const target of targets) {
  test(`missing ${target} prevents complete release verification`, async t => {
    const { directory } = await fixture(t); await rm(join(directory, 'prebuilds', target), { recursive: true });
    await assert.rejects(verifyFrameForwardingPrebuilds(directory), /ENOENT/);
  });
  for (const kind of ['addon', 'library']) {
    test(`${target} rejects another architecture in its ${kind} even with a matching hash`, async t => {
      const { directory } = await fixture(t);
      const wrong = target.replace(/(arm64|x64)$/, target.endsWith('arm64') ? 'x64' : 'arm64');
      const file = kind === 'addon' ? 'frame-forwarding.node' : target.startsWith('win32-') ? 'dsh_frame_forwarding_sdk.lib' : 'libdsh_frame_forwarding_sdk.a';
      const bytes = kind === 'addon' ? object(wrong, true) : archive(wrong);
      await writeFile(join(directory, 'prebuilds', target, file), bytes);
      await receipt(directory, target, value => { value.files[file] = hash(bytes); });
      const [platform, arch] = target.split('-');
      await assert.rejects(verifyFrameForwardingPackage(directory, { platform, arch }), /is not (Windows|macOS)/);
    });
  }
}
for (const [name, change, error] of [
  ['dirty source receipts', value => { value.sourceDirty = true; }, /built from dirty SDK sources/],
  ['mixed source commits', value => { value.sourceCommit = 'b'.repeat(40); }, /source commit differs/],
  ['different versions', value => { value.version = '0.0.0'; }, /build receipt does not match/],
  ['different protocols', value => { value.protocolVersion = 1; }, /build receipt does not match/],
  ['protocol 1 builds without transferable channels', value => { delete value.capabilities; }, /build receipt does not match/],
  ['omitted source hashes', value => { delete value.sources['src/node-producer.cc']; }, /source inventory differs/],
  ['unrecorded artifacts', value => { value.files['other.node'] = '0'.repeat(64); }, /artifact inventory differs/],
]) {
  test(name, async t => {
    const { directory } = await fixture(t); await receipt(directory, targets[3], change);
    await assert.rejects(verifyFrameForwardingPrebuilds(directory), error);
  });
}
test('binary modification is rejected before attempting to load the addon', async t => {
  const { directory } = await fixture(t);
  await writeFile(join(directory, 'prebuilds', targets[0], 'frame-forwarding.node'), Buffer.alloc(128));
  await assert.rejects(verifyFrameForwardingPrebuilds(directory), /artifact hash mismatch/);
});
test('SDK source modification is rejected', async t => {
  const { directory } = await fixture(t);
  await writeFile(join(directory, 'include/dsh_frame_forwarding.h'), 'changed');
  await assert.rejects(verifyFrameForwardingPrebuilds(directory), /Frame-forwarding source receipt differs/);
});
test('the containing Kit version and requested source commit are checked', async t => {
  const { directory } = await fixture(t);
  await assert.rejects(verifyFrameForwardingPrebuilds(directory, { version: '0.0.0' }), /version differs/);
  await assert.rejects(verifyFrameForwardingPrebuilds(directory, { sourceCommit: 'b'.repeat(40) }), /source commit differs/);
});
