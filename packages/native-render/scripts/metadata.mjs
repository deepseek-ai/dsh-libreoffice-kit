/** Shared source inventory and metadata for the native-render payload in LibreOffice Kit. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const targets = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64'];
export const buildSources = [
  'include/dsh_render.h', 'include/dsh_render_engine.h', 'include/dsh_render_node.h', 'include/dsh_webgpu.h',
  'src/node-producer.cc', 'src/producer-internal.h', 'src/transport.h', 'src/transport.cc', 'src/relay-transport.inc',
  'src/window-presentation.h', 'src/window-presentation.cc', 'src/window-receiver.inc', 'src/producer.cc',
  'src/receiver.cc', 'src/win-delay-load.cc', 'src/win-delay-load.LICENSE', 'src/webgpu.cc',
  'CMakeLists.txt', 'sdk.json', 'scripts/build.mjs', 'scripts/metadata.mjs', 'scripts/source-identity.mjs', 'scripts/build-webgpu.mjs', 'webgpu-dependencies.json',
];
export const webgpuSources = ['CMakeLists.txt', 'sdk.json', 'scripts/metadata.mjs', 'webgpu-dependencies.json',
  'scripts/build-webgpu.mjs', 'include/dsh_render.h', 'include/dsh_render_engine.h', 'include/dsh_render_node.h',
  'include/dsh_webgpu.h', 'src/producer.cc', 'src/producer-internal.h', 'src/transport.cc', 'src/transport.h',
  'src/relay-transport.inc', 'src/webgpu.cc'];
export const presentationFiles = ['browser/index', 'browser/types', 'browser/painters', 'browser/display', 'browser/window-painter',
  'electron/index', 'electron/adapter', 'electron/transfer', 'electron/preload']
  .flatMap(file => [`lib/${file}.js`, `lib/${file}.d.ts`]);
export const exampleFiles = ['examples/gpu/producer.cc', 'examples/direct2d/c-producer.cc',
  'examples/direct2d/node-producer.mjs', 'examples/electron-baseline/main.mjs'];
export const payloadFiles = [
  ...presentationFiles, ...exampleFiles,
  'index.mjs', 'index.d.ts', 'verify.mjs', 'verify.d.mts', 'receipt.json',
  'LICENSE', 'README.md', 'README.zh.md', ...buildSources,
  'scripts/verify-prebuilds.mjs',
  'examples/direct2d/addon.cc', 'examples/direct2d/engine.cc', 'examples/direct2d/engine.h',
  'examples/direct2d/scene.cc', 'examples/direct2d/scene.h', 'examples/direct2d/build.mjs',
  'examples/direct2d/producer.ts', 'examples/direct2d/producer.js', 'examples/direct2d/producer.d.ts',
  'examples/direct2d/index.d.ts',
];

export function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Generate source metadata from the single version owned by the public Kit package. */
export function updateSdkMetadata(root = sdkRoot) {
  const kitFile = existsSync(join(root, '../package.json')) ? join(root, '../package.json') : join(root, '../entry/package.json');
  const kit = JSON.parse(readFileSync(kitFile, 'utf8'));
  const sdk = { version: kit.version, protocolVersion: 1, header: 'include/dsh_render.h',
    sources: ['src/transport.cc', 'src/producer.cc'], cxxStandard: 17, platforms: targets,
    examples: { gpuProducer: 'examples/gpu/producer.cc', direct2dReference: 'examples/direct2d/c-producer.cc' },
    staticLibraries: Object.fromEntries(targets.map(target => [target,
      `prebuilds/${target}/${target.startsWith('win32-') ? 'dsh_render_sdk.lib' : 'libdsh_render_sdk.a'}`])),
    buildSources };
  writeFileSync(join(root, 'sdk.json'), JSON.stringify(sdk, null, 2) + '\n');
  writeFileSync(join(root, 'receipt.json'), JSON.stringify({ package: '@deepseek-ai/libreoffice-kit',
    version: kit.version, protocolVersion: 1,
    files: Object.fromEntries(['LICENSE', ...webgpuSources].map(file => [file, hashFile(join(root, file))])) }, null, 2) + '\n');
  return sdk;
}
