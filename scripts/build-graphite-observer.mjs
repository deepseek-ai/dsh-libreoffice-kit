/** Build the SDK's test-only shared-frame observer for the current Node host. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * Compile a matching-host observer; Windows requires an initialized MSVC environment.
 * @param sdk - Native render SDK source directory containing examples/inspect-frame.cc.
 * @param output - Destination Node addon, with compiler intermediates in its directory.
 * @param nodeInclude - Matching Node header directory.
 * @param nodeLibrary - Matching Windows Node import library; defaults to DSH_NODE_LIB.
 * @returns The absolute path to the compiled addon.
 */
export function buildGraphiteObserver(sdk, output, nodeInclude, nodeLibrary = process.env.DSH_NODE_LIB) {
  assert(['darwin', 'win32'].includes(process.platform), 'Shared-frame observers support only macOS and Windows.');
  const source = resolve(sdk, 'examples/inspect-frame.cc');
  const addon = resolve(output), include = resolve(nodeInclude);
  assert(existsSync(source), 'The SDK must include examples/inspect-frame.cc.');
  assert(existsSync(resolve(include, 'node_api.h')), 'The Node include directory must contain node_api.h.');
  let command, args;
  if (process.platform === 'win32') {
    assert(nodeLibrary && existsSync(nodeLibrary), 'Set DSH_NODE_LIB to the matching Node node.lib.');
    command = 'cl';
    args = ['/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602',
      '/DNAPI_VERSION=8', '/DNODE_GYP_MODULE_NAME=inspect_frame', '/I' + include,
      '/LD', source, '/Fo' + resolve(dirname(addon), 'inspect.obj'), '/link',
      '/OUT:' + addon, '/IMPLIB:' + resolve(dirname(addon), 'inspect.lib'),
      resolve(nodeLibrary), 'd3d11.lib', 'dxgi.lib'];
  } else {
    command = 'clang++';
    args = ['-std=c++17', '-O2', '-shared', '-undefined', 'dynamic_lookup',
      '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=inspect_frame', '-I' + include,
      source, '-framework', 'IOSurface', '-o', addon];
  }
  mkdirSync(dirname(addon), { recursive: true });
  const result = spawnSync(command, args, { cwd: dirname(addon), stdio: 'inherit' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} failed to build the shared-frame observer`);
  return addon;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 5, 'Usage: node scripts/build-graphite-observer.mjs <sdk-root> <output.node> <node-include>');
  console.log(buildGraphiteObserver(...process.argv.slice(2)));
}
