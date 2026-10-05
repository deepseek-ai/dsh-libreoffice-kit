/** Verify the public subpaths and lifecycle of an installed Kit SDK without tools or network. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const child = `
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const target = process.argv[1];
const version = process.argv[2];
const sdkFile = fileURLToPath(import.meta.resolve('@deepseek-ai/libreoffice-kit/native-render/sdk'));
const directory = dirname(sdkFile);
const { verifyNativeRenderPrebuilds } = await import('@deepseek-ai/libreoffice-kit/native-render/verify');
const identity = await verifyNativeRenderPrebuilds(directory, { version });
const { createDirect2DProducer } = await import('@deepseek-ai/libreoffice-kit/native-render/examples/direct2d');
assert.equal(typeof createDirect2DProducer, 'function');
assert.equal(target, process.platform + '-' + process.arch, 'Installed SDK lifecycle requires the target host');
const { createBudget, createReceiver, createProducer } = await import('@deepseek-ai/libreoffice-kit/native-render');
let producer;
let receive, incoming;
const received = new Promise((resolve, reject) => { receive = event => {
  if (event.type === 'message') resolve(event.text);
  else if (event.type === 'error') reject(new Error(event.text));
}; });
const delivered = new Promise((resolve, reject) => { incoming = event => {
  if (event.type === 'message') resolve(event.text);
  else if (event.type === 'error') reject(new Error(event.text));
}; });
const receiver = createReceiver({ maxFrames: 1, maxBytes: 65536, budget: createBudget(65536),
  displayAdapter: process.platform === 'win32' ? '0:1' : null, readbackTimeoutMs: 10000 }, receive);
try {
  producer = createProducer({ endpoint: receiver.endpoint, maxPendingOperations: 4, operationTimeoutMs: 10000 }, incoming);
  receiver.bindProducer(process.pid);
  await producer.ready;
  await producer.send('{"sdk":"producer"}');
  assert.equal(await received, '{"sdk":"producer"}');
  receiver.send('{"sdk":"receiver"}');
  assert.equal(await delivered, '{"sdk":"receiver"}');
} finally {
  try { if (producer) { await producer.close(); await producer.closed; } }
  finally { await receiver.close(); }
}
const sha256 = createHash('sha256').update(await readFile(join(directory, 'prebuilds', target, 'render.node'))).digest('hex');
console.log(JSON.stringify({ ...identity, target, sha256 }));
`;

/** Execute installed exports in a child so the addon has exited before callers remove its directory. */
export async function verifyInstalledNativeRender(kitDirectory, target) {
  const kit = JSON.parse(await readFile(join(kitDirectory, 'package.json'), 'utf8'));
  if (kit.name !== '@deepseek-ai/libreoffice-kit') throw new Error('Expected the installed LibreOffice Kit package');
  const env = { ...process.env, PATH: '' };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', child, target, kit.version],
    { cwd: kitDirectory, env, timeout: 30000, windowsHide: true });
  return JSON.parse(result.stdout.trim());
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [directory, target] = process.argv.slice(2);
  if (!directory || !target) throw new Error('Usage: verify-installed.mjs <installed-kit-root> <platform-arch>');
  console.log(JSON.stringify(await verifyInstalledNativeRender(resolve(directory), target)));
}
