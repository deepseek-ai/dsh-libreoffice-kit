/** Compile the Direct2D producer without invoking a native compiler or downloading binaries. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdkRoot } from './metadata.mjs';

export function buildNativeRenderJavaScript(root = sdkRoot) {
  const presentation = spawnSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '--project', join(root, 'tsconfig.presentation.json')], { cwd: root, stdio: 'inherit' });
  if (presentation.error) throw presentation.error;
  if (presentation.status !== 0 || presentation.signal) throw new Error(`Presentation TypeScript build failed (${presentation.status}/${presentation.signal})`);
  const output = mkdtempSync(join(tmpdir(), 'kit-native-render-js-'));
  try {
    const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    const result = spawnSync(process.execPath, [compiler, '--ignoreConfig', '--strict', '--declaration',
      '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', '--types', 'node',
      '--outDir', output, join(root, 'examples/direct2d/producer.ts')], { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0 || result.signal) throw new Error(`Direct2D TypeScript build failed (${result.status}/${result.signal})`);
    writeFileSync(join(root, 'examples/direct2d/producer.js'), readFileSync(join(output, 'producer.js'), 'utf8')
      .replaceAll("'../../index.js'", "'../../index.mjs'"));
    copyFileSync(join(output, 'producer.d.ts'), join(root, 'examples/direct2d/producer.d.ts'));
  } finally { rmSync(output, { recursive: true, force: true, maxRetries: 3 }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  buildNativeRenderJavaScript();
