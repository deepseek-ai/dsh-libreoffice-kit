import assert from 'node:assert/strict';
import test from 'node:test';
import { publicWebGpuReceipt } from '../scripts/stage-native.mjs';
import { auditBytes } from '../scripts/publication-privacy.mjs';

test('published WebGPU receipt maps Python outside the build tree while retaining artifact identity', () => {
  for (const python of ['C:\\Users\\private-builder\\Python Runtime\\python.exe', '/Users/private-builder/tools/python3']) {
    const receipt = { configure: [`-DPython3_EXECUTABLE=${python}`, '-DCMAKE_INSTALL_PREFIX=C:/kit/build/dsh-webgpu'],
      sources: { 'src/graphite-interop.cc': 'source-hash' }, artifacts: { 'lib/dawn.lib': 'artifact-hash' } };
    const options = { identifiers: ['private-builder'], secrets: [] };
    assert.throws(() => auditBytes(Buffer.from(JSON.stringify(receipt)), 'receipt.json', options), /privacy check failed/);
    const published = publicWebGpuReceipt(receipt, { workspace: 'C:/kit', build: 'C:/kit/build' });
    auditBytes(Buffer.from(JSON.stringify(published)), 'receipt.json', options);
    assert.deepEqual(published.configure, ['-DPython3_EXECUTABLE=/build/libreoffice-kit/tools/python',
      '-DCMAKE_INSTALL_PREFIX=/build/libreoffice-kit/build/dsh-webgpu']);
    assert.deepEqual(published.sources, receipt.sources);
    assert.deepEqual(published.artifacts, receipt.artifacts);
    assert.equal(receipt.configure[0], `-DPython3_EXECUTABLE=${python}`);
  }
});
