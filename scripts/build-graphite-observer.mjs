/** Build a test-only reader for a frame retained by the current Node receiver. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Build the maintained Windows helper, which locks the held texture's keyed mutex before readback.
 * @param sdk - Current SDK source directory containing test/texture-inspector.cc.
 * @param output - Destination executable; compiler intermediates stay beside it.
 * @returns Executable path and a blocking, test-only BGRA reader for a retained frame.
 */
function buildWindowsGraphiteObserver(sdk, output) {
  assert.equal(process.platform, 'win32');
  const source = resolve(sdk, 'test/texture-inspector.cc'), executable = resolve(output);
  assert(existsSync(source), 'The SDK must include test/texture-inspector.cc.');
  mkdirSync(dirname(executable), { recursive: true });
  const build = spawnSync('cl', ['/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', source,
    '/Fo' + resolve(dirname(executable), 'inspect.obj'), '/Fe' + executable, '/link', 'd3d11.lib', 'dxgi.lib'],
  { cwd: dirname(executable), stdio: 'inherit', windowsHide: true });
  if (build.error) throw build.error;
  assert.equal(build.status, 0, 'Failed to compile the Windows shared-frame observer');
  return {
    executable,
    inspect(handle, width, height) {
      assert(Buffer.isBuffer(handle) && handle.length === 8, 'Expected a native texture handle');
      assert(Number.isSafeInteger(width) && width > 0 && width <= 8192);
      assert(Number.isSafeInteger(height) && height > 0 && height <= 8192);
      const result = spawnSync(executable, ['read', String(process.pid), String(handle.readBigUInt64LE())], {
        timeout: 15000, windowsHide: true, maxBuffer: width * height * 4 + 65536,
      });
      if (result.error) throw result.error;
      assert.equal(result.signal, null, result.stderr?.toString());
      assert.equal(result.status, 0, result.stderr.toString());
      assert.equal(result.stdout.length, width * height * 4, 'Shared texture dimensions differ');
      return result.stdout;
    },
  };
}

/**
 * Compile a blocking BGRA reader; the caller must retain each receiver frame until inspect returns.
 * @param sdk - SDK directory containing the maintained Windows texture-inspector source.
 * @param output - Directory for the helper and compiler intermediates.
 * @param nodeInclude - Matching Node headers, required only for the macOS IOSurface addon.
 * @returns A synchronous pixel reader, binary path, and macOS visibleWindowCount(pid) observer.
 */
export function buildGraphiteObserver(sdk, output, nodeInclude) {
  assert(['darwin', 'win32'].includes(process.platform), 'Shared-frame observers support only macOS and Windows.');
  if (process.platform === 'win32') {
    const observer = buildWindowsGraphiteObserver(sdk, resolve(output, 'inspect.exe'));
    return { binary: observer.executable, inspect: observer.inspect };
  }
  const source = fileURLToPath(new URL('../test/iosurface-observer.cc', import.meta.url));
  const addon = resolve(output, 'inspect.node'), include = resolve(nodeInclude);
  assert(existsSync(resolve(include, 'node_api.h')), 'The Node include directory must contain node_api.h.');
  const args = ['-std=c++17', '-O2', '-shared', '-undefined', 'dynamic_lookup',
    '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=inspect_frame', '-I' + include,
    source, '-framework', 'IOSurface', '-framework', 'CoreGraphics', '-o', addon];
  mkdirSync(dirname(addon), { recursive: true });
  const result = spawnSync('clang++', args, { cwd: dirname(addon), stdio: 'inherit' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'clang++ failed to build the IOSurface observer');
  const observer = createRequire(import.meta.url)(addon);
  return { binary: addon, inspect: observer.inspect, visibleWindowCount: observer.visibleWindowCount };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 5, 'Usage: node scripts/build-graphite-observer.mjs <sdk-root> <output-directory> <node-include>');
  console.log(buildGraphiteObserver(...process.argv.slice(2)).binary);
}
