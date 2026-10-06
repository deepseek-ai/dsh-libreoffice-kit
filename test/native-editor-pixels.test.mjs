import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('native tiles match Uint8ClampedArray for every channel and alpha in both channel orders', { skip: process.platform === 'win32' }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-editor-pixels-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'pixels.cxx'), executable = join(directory, 'pixels');
  writeFileSync(source, `#include "editor-pixels.hxx"
#include <cstdio>
int main() {
    for (int mode = 0; mode < 2; ++mode) {
        std::vector<unsigned char> pixels;
        for (int alpha = 0; alpha < 256; ++alpha)
            for (int channel = 0; channel < 256; ++channel) {
                pixels.push_back(channel); pixels.push_back(255 - channel);
                pixels.push_back((channel + 73) % 256); pixels.push_back(alpha);
            }
        auto* allocation = pixels.data();
        dsh::editor::straightRgba(pixels, mode);
        if (pixels.data() != allocation) return 1;
        if (std::fwrite(pixels.data(), 1, pixels.size(), stdout) != pixels.size()) return 2;
    }
    std::vector<unsigned char> invalid(4);
    try { dsh::editor::straightRgba(invalid, 2); return 3; } catch (const std::runtime_error&) {}
    invalid.resize(3);
    try { dsh::editor::straightRgba(invalid, 0); return 4; } catch (const std::runtime_error&) {}
}
`);
  const compile = spawnSync('c++', ['-std=c++17', '-O2', '-I', fileURLToPath(new URL('../engine/native/', import.meta.url)), source, '-o', executable], { encoding: 'utf8', timeout: 30000 });
  assert.equal(compile.status, 0, compile.stderr);
  const result = spawnSync(executable, [], { maxBuffer: 1024 * 1024, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr.toString());
  const expected = new Uint8ClampedArray(2 * 256 * 256 * 4);
  let offset = 0;
  for (const mode of [0, 1]) for (let alpha = 0; alpha < 256; alpha++) for (let channel = 0; channel < 256; channel++) {
    const multiplier = alpha === 0 ? 0 : 255 / alpha;
    const channels = [channel, 255 - channel, (channel + 73) % 256];
    expected[offset++] = channels[mode === 0 ? 0 : 2] * multiplier;
    expected[offset++] = channels[1] * multiplier;
    expected[offset++] = channels[mode === 0 ? 2 : 0] * multiplier;
    expected[offset++] = alpha;
  }
  assert.deepEqual(result.stdout, Buffer.from(expected));
});
