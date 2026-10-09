/** Compile browser and Electron presentation without invoking a native compiler or downloading binaries. */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdkRoot } from './metadata.mjs';

export function buildFrameForwardingJavaScript(root = sdkRoot) {
  const presentation = spawnSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '--project', join(root, 'tsconfig.presentation.json')], { cwd: root, stdio: 'inherit' });
  if (presentation.error) throw presentation.error;
  if (presentation.status !== 0 || presentation.signal) throw new Error(`Presentation TypeScript build failed (${presentation.status}/${presentation.signal})`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  buildFrameForwardingJavaScript();
