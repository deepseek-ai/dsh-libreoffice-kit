import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { publicFrameForwardingSdkBuildReceipt, frameForwardingSdkFiles, verifyFrameForwardingSdkBuildSources } from '../engine/native/frame-forwarding-sdk.mjs';
import { auditBytes } from '../scripts/publication-privacy.mjs';
import { root } from '../scripts/platform-matrix.mjs';
import { webgpuBuildSources } from '../packages/frame-forwarding/scripts/build-webgpu.mjs';

test('the executable WebGPU recipe hashes the complete native SDK source set', async () => {
  const sources = await webgpuBuildSources(join(root, 'packages/frame-forwarding'));
  assert.doesNotThrow(() => verifyFrameForwardingSdkBuildSources(root, { sources }));
  assert.equal(sources['src/relay-transport.inc'], createHash('sha256')
    .update(readFileSync(join(root, 'packages/frame-forwarding/src/relay-transport.inc'))).digest('hex'));
});

test('SDK source receipts survive a checkout with Windows newline conversion enabled', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-sdk-checkout-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const git = args => execFileSync('git', args, { cwd: directory, stdio: 'pipe' });
  git(['init', '-q']);
  mkdirSync(join(directory, 'packages/frame-forwarding'), { recursive: true });
  copyFileSync(join(root, '.gitattributes'), join(directory, '.gitattributes'));
  const files = frameForwardingSdkFiles(root);
  for (const file of files) { mkdirSync(dirname(join(directory, file)), { recursive: true }); copyFileSync(join(root, file), join(directory, file)); }
  git(['-c', 'core.autocrlf=false', 'add', '.']);
  for (const file of files) writeFileSync(join(directory, file), 'replace on checkout');
  git(['-c', 'core.autocrlf=true', 'checkout-index', '--force', '--all']);
  assert.deepEqual(frameForwardingSdkFiles(directory), files);
  writeFileSync(join(directory, files[1]), 'changed SDK bytes');
  assert.throws(() => frameForwardingSdkFiles(directory), /SDK source hash differs/);
});

test('an engine build rejects SDK sources that predate transferable frame-forwarding channels', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-sdk-capability-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  for (const file of frameForwardingSdkFiles(root)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    copyFileSync(join(root, file), join(directory, file));
  }
  const sdkFile = join(directory, 'packages/frame-forwarding/sdk.json'), receiptFile = join(directory, 'packages/frame-forwarding/receipt.json');
  const sdk = JSON.parse(readFileSync(sdkFile, 'utf8')), receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  assert.deepEqual(sdk.capabilities, ['transferable-tx', 'producer-local-handles']);
  // A protocol 1 receipt without the capability is the previous PID-bound SDK.
  delete receipt.capabilities;
  writeFileSync(receiptFile, JSON.stringify(receipt));
  assert.throws(() => frameForwardingSdkFiles(directory), /Unsupported frame-forwarding SDK source receipt/);
});

test('staging rejects a compiled SDK from a different source recipe', () => {
  const { files } = JSON.parse(readFileSync(join(root, 'packages/frame-forwarding/receipt.json'), 'utf8'));
  const sources = Object.fromEntries(Object.entries(files).filter(([file]) => file !== 'LICENSE'));
  assert.doesNotThrow(() => verifyFrameForwardingSdkBuildSources(root, { sources }));
  assert.throws(() => verifyFrameForwardingSdkBuildSources(root, {}), /no SDK source hashes/);
  assert.throws(() => verifyFrameForwardingSdkBuildSources(root, { sources: {} }), /no SDK source hashes/);
  assert.throws(() => verifyFrameForwardingSdkBuildSources(root, { sources: { ...sources, 'src/graphite-interop.cc': '0'.repeat(64) } }), /SDK source differs: src\/graphite-interop.cc/);
  assert.throws(() => verifyFrameForwardingSdkBuildSources(root, { sources: { ...sources, 'foreign.cc': '0'.repeat(64) } }), /SDK source differs: foreign.cc/);
});

test('staging requires every compiled input declared by the current SDK source receipt', () => {
  const { files } = JSON.parse(readFileSync(join(root, 'packages/frame-forwarding/receipt.json'), 'utf8'));
  const sources = Object.fromEntries(Object.entries(files).filter(([file]) => file !== 'LICENSE'));
  for (const file of Object.keys(sources)) {
    const incomplete = { ...sources };
    delete incomplete[file];
    assert.throws(() => verifyFrameForwardingSdkBuildSources(root, { sources: incomplete }),
      { message: `WebGPU build omits SDK source: ${file}` });
  }
  assert.throws(() => verifyFrameForwardingSdkBuildSources(root, { sources: { ...sources, LICENSE: files.LICENSE } }),
    /SDK source differs: LICENSE/);
});

test('a source receipt containing a relay include requires its matching compiled hash', t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-sdk-relay-receipt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  for (const file of frameForwardingSdkFiles(root)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    copyFileSync(join(root, file), join(directory, file));
  }
  const sdk = join(directory, 'packages/frame-forwarding');
  const source = JSON.parse(readFileSync(join(sdk, 'receipt.json'), 'utf8'));
  const include = 'src/relay-transport.inc';
  // The synthetic source set exercises include tracking independently of relay implementation changes.
  const bytes = Buffer.from('// Synthetic relay include for source-receipt validation.\n');
  writeFileSync(join(sdk, include), bytes);
  source.files[include] = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(sdk, 'receipt.json'), JSON.stringify(source));
  assert.ok(frameForwardingSdkFiles(directory).includes(`packages/frame-forwarding/${include}`));
  const sources = Object.fromEntries(Object.entries(source.files).filter(([file]) => file !== 'LICENSE'));
  assert.doesNotThrow(() => verifyFrameForwardingSdkBuildSources(directory, { sources }));
  const incomplete = { ...sources };
  delete incomplete[include];
  assert.throws(() => verifyFrameForwardingSdkBuildSources(directory, { sources: incomplete }),
    { message: `WebGPU build omits SDK source: ${include}` });
  assert.throws(() => verifyFrameForwardingSdkBuildSources(directory, { sources: { ...sources, [include]: '0'.repeat(64) } }),
    { message: `WebGPU build SDK source differs: ${include}` });
});

test('packaged SDK recipes omit external cache and Python home paths without changing build hashes', () => {
  for (const home of ['/home/private-builder', 'C:\\Users\\private-builder']) {
    const slash = home.includes('\\') ? '\\' : '/';
    const path = value => home + slash + value.replaceAll('/', slash);
    const receipt = { sources: { 'src/graphite-interop.cc': 'a'.repeat(64) }, artifacts: { 'lib/dawn.lib': 'b'.repeat(64) },
      configure: ['-S', path('sdk'), '-B', path('external-cache/win32-x64-clang'),
        `-DDSH_DAWN_SOURCE_DIR=${path('custom-dawn')}`, `-DCMAKE_INSTALL_PREFIX=${path('engine/dsh-webgpu')}`,
        `-DPython3_EXECUTABLE=${path('Python Tools/python.exe')}`, `-DDAWN_ABSEIL_DIR=${path('external-cache/dependencies/abseil')}`,
        `-DCMAKE_CXX_FLAGS=-ffile-prefix-map="${path('external-cache').replaceAll('\\', '/')}=/dsh-build"`,
        '-DCMAKE_CXX_COMPILER_TARGET=aarch64-pc-windows-msvc'] };
    const before = JSON.stringify(receipt);
    assert.throws(() => auditBytes(Buffer.from(before), 'webgpu-build.json'), /privacy check failed/);
    const result = publicFrameForwardingSdkBuildReceipt(receipt);
    assert.doesNotThrow(() => auditBytes(Buffer.from(JSON.stringify(result)), 'webgpu-build.json'));
    assert.deepEqual(result.sources, receipt.sources);
    assert.deepEqual(result.artifacts, receipt.artifacts);
    assert.ok(result.configure.includes('-DPython3_EXECUTABLE=python3'));
    assert.ok(result.configure.includes('-DCMAKE_CXX_COMPILER_TARGET=aarch64-pc-windows-msvc'));
    assert.equal(JSON.stringify(receipt), before, 'The private compilation receipt stays unchanged');
  }
});

test('Graphite interop ships as internal C++ source with only the frame-forwarding C header public', () => {
  const sdk = join(root, 'packages/frame-forwarding');
  const metadata = JSON.parse(readFileSync(join(sdk, 'sdk.json'), 'utf8'));
  assert.equal(metadata.header, 'include/dsh_frame_forwarding.h');
  assert.deepEqual(metadata.buildSources.filter(file => file.startsWith('include/')), ['include/dsh_frame_forwarding.h']);
  for (const file of ['src/graphite-interop-internal.hxx', 'src/graphite-interop.cc']) {
    assert.ok(metadata.buildSources.includes(file));
    const source = readFileSync(join(sdk, file), 'utf8');
    assert.match(source, /namespace dsh::graphite::detail/);
    assert.doesNotMatch(source, /extern "C"|DshWebGPU|dsh_webgpu_/);
  }
  for (const file of ['include/dsh_webgpu.h', 'src/dsh_webgpu.h', 'src/webgpu.cc'])
    assert.equal(existsSync(join(sdk, file)), false, file);
});
