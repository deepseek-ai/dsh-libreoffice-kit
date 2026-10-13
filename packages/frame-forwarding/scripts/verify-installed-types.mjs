/** Typecheck a consumer of the installed SDK exports without writing into that installation. */
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sdkRoot } from './metadata.mjs';

/** Compile public subpath declarations using this test package's TypeScript and Node types. */
export function verifyInstalledFrameForwardingTypes(kitDirectory) {
  const kit = JSON.parse(readFileSync(join(kitDirectory, 'package.json'), 'utf8'));
  if (kit.name !== '@deepseek-ai/libreoffice-kit') throw new Error('Expected the installed LibreOffice Kit package');
  const temporary = mkdtempSync(join(tmpdir(), 'kit-render-type-consumer-'));
  let link;
  try {
    const scope = join(temporary, 'node_modules/@deepseek-ai'); mkdirSync(scope, { recursive: true });
    const destination = join(scope, 'libreoffice-kit'); symlinkSync(resolve(kitDirectory), destination, 'junction'); link = destination;
    const consumer = join(temporary, 'consumer.mts');
    writeFileSync(consumer, `import type { FrameForwardingProducerOptions, FrameForwardingProducer } from '@deepseek-ai/libreoffice-kit/frame-forwarding';
import { createProducer } from '@deepseek-ai/libreoffice-kit/frame-forwarding';
import { verifyFrameForwardingPackage } from '@deepseek-ai/libreoffice-kit/frame-forwarding/verify';
export function connect(options: FrameForwardingProducerOptions): FrameForwardingProducer {
  return createProducer(options, event => { if (event.type === 'error') throw new Error(event.text); });
}
import { FrameForwardingFrameDisplay, type FrameForwardingFrameLease, type FrameForwardingCapture } from '@deepseek-ai/libreoffice-kit/frame-forwarding/browser';
type ViewId = string & { readonly applicationView: unique symbol };
export async function present(lease: FrameForwardingFrameLease<ViewId>): Promise<FrameForwardingCapture<ViewId>> {
  const display = await FrameForwardingFrameDisplay.create<ViewId>('canvas2d', () => {});
  try {
    display.setGeneration(lease.metadata.generation);
    await display.present(lease);
    return await display.capture({ version: lease.metadata.generation, width: 1, height: 1, visible: true, deviceScaleFactor: 1 });
  } finally { await display.dispose(); }
}
export const verify: (directory: string, target: { platform: string; arch: string }) => Promise<void> = verifyFrameForwardingPackage;
`);
    const result = spawnSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '--ignoreConfig',
      '--noEmit', '--strict', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022',
      '--types', 'node', '--typeRoots', join(sdkRoot, 'node_modules/@types'), consumer],
    { cwd: temporary, encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0 || result.signal) throw new Error(`Installed SDK TypeScript consumer failed (${result.status}/${result.signal}): ${result.stdout}${result.stderr}`);
    return { typescriptConsumer: true };
  } finally {
    if (link) unlinkSync(link);
    rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Usage: verify-installed-types.mjs <installed-kit-root>');
  console.log(JSON.stringify(verifyInstalledFrameForwardingTypes(resolve(process.argv[2]))));
}
