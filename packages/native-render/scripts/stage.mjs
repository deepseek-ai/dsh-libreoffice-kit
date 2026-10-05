/** Stage the complete SDK into the public Kit package without compiling native code. */
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildNativeRenderJavaScript } from './build-js.mjs';
import { payloadFiles, sdkRoot, targets, updateSdkMetadata } from './metadata.mjs';
import { verifyNativeRenderPrebuilds } from '../verify.mjs';
import { nativeRenderSourceIdentity } from './source-identity.mjs';

/** Copy only the declared SDK payload; release staging always requires four verified targets. */
export async function stageNativeRender({ source = sdkRoot, destination = join(sdkRoot, '../entry/native-render'), requirePrebuilds = true, sourceCommit } = {}) {
  const sdk = updateSdkMetadata(source);
  buildNativeRenderJavaScript(source);
  if (requirePrebuilds) {
    const identity = nativeRenderSourceIdentity(source, { expectedCommit: sourceCommit, requireClean: true });
    await verifyNativeRenderPrebuilds(source, { version: sdk.version, sourceCommit: identity.sourceCommit });
  }
  await rm(destination, { recursive: true, force: true, maxRetries: 3 });
  const files = [...payloadFiles];
  for (const target of targets) {
    for (const file of ['render.node', target.startsWith('win32-') ? 'dsh_render_sdk.lib' : 'libdsh_render_sdk.a', 'manifest.json']) {
      const path = `prebuilds/${target}/${file}`;
      if (requirePrebuilds || existsSync(join(source, path))) files.push(path);
    }
  }
  for (const file of files) {
    const output = join(destination, file);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(join(source, file), output);
  }
  const kit = JSON.parse(await readFile(join(destination, '../package.json'), 'utf8'));
  if (kit.version !== sdk.version) throw new Error('Staged native-render version differs from its Kit package');
  return { version: sdk.version, files: files.length, complete: requirePrebuilds };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--sources-only')) throw new Error('Usage: stage.mjs [--sources-only]');
  console.log(JSON.stringify(await stageNativeRender({ requirePrebuilds: !args.includes('--sources-only') })));
}
