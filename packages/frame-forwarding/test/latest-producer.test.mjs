/** A latest-frame producer keeps rendering while its receiver holds every credit, then delivers its newest frame. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createBudget, createReceiver, packageRoot } from './sdk-fixture.mjs';
import { displayAdapter } from './gpu-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'kit-render-latest-'));
after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
const output = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`);
const executable = join(temporary, `latest-producer${process.platform === 'win32' ? '.exe' : ''}`);
const include = join(packageRoot, 'include'), source = join(root, 'test/latest-producer.cc');
const args = process.platform === 'darwin'
  ? ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17', '-I' + include, source, join(output, 'libdsh_frame_forwarding_sdk.a'), '-framework', 'IOSurface', '-framework', 'CoreFoundation', '-lbsm', '-o', executable]
  : ['/nologo', '/std:c++17', '/EHsc', '/MD', '/I' + include, source, join(output, 'dsh_frame_forwarding_sdk.lib'), '/Fo' + temporary + '/', '/Fe:' + executable, '/link', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib'];
const build = spawnSync(process.platform === 'darwin' ? 'clang++' : 'cl', args, { cwd: temporary, encoding: 'utf8', timeout: 30000, windowsHide: true });
assert.equal(build.error, undefined, String(build.error));
assert.equal(build.signal, null, build.stdout + build.stderr);
assert.equal(build.status, 0, build.stdout + build.stderr);

test('latest submission keeps the producer rendering under held credit and delivers its newest frame on release', { timeout: 20000 }, async t => {
  const bytes = 1024 * 1024;
  const queues = { frame: [], message: [], failed: [] }, waiters = { frame: [], message: [], failed: [] };
  let connection;
  const receiver = createReceiver({ maxFrames: 3, maxBytes: bytes, budget: createBudget(bytes), displayAdapter, readbackTimeoutMs: 10000 }, event => {
    if (event.type === 'connected') connection = event.connectionId;
    if (event.type === 'disconnected' && event.text) event = { type: 'failed', text: event.text };
    if (!(event.type in queues)) return;
    const waiter = waiters[event.type].shift();
    if (waiter) waiter(event); else queues[event.type].push(event);
  });
  const child = spawn(executable, [receiver.tx], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const done = once(child, 'exit'); void done.catch(() => {});
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    try { if (child.exitCode === null && child.signalCode === null) child.kill(); await done; }
    finally { await receiver.close(); }
  });
  const next = async type => {
    if (queues.failed.length > 0) throw new Error(queues.failed[0].text + stderr);
    return queues[type].shift() ?? await new Promise(resolve => waiters[type].push(resolve));
  };
  const report = async () => { receiver.send(connection, 'report'); return JSON.parse((await next('message')).text); };
  // With three receiver frames, two latest submissions stay in flight and the third surface remains with the producer.
  const held = [await next('frame'), await next('frame')];
  // A third render proves the third surface is allocated; allocation is the only reason acquisition returns no surface.
  let before = await report();
  while (before.renders < 3) { await delay(5); before = await report(); }
  await delay(300);
  const during = await report();
  assert.equal(queues.frame.length, 0, 'a third frame arrived while the receiver held both latest credits');
  assert.ok(during.renders - before.renders >= 20, `producer rendered ${during.renders - before.renders} frames under held credit`);
  assert.equal(during.unavailable, before.unavailable, 'acquisition returned no surface while credit was held');
  t.diagnostic(`renders under held credit: ${during.renders - before.renders}; slowest submit ${during.slowestSubmitMs} ms`);
  const states = held.map(frame => JSON.parse(frame.metadata).state);
  assert.ok(states[0] < states[1]);
  assert.equal(receiver.release(held[0].deliveryId), true);
  const newest = await next('frame');
  assert.ok(JSON.parse(newest.metadata).state >= during.state, 'the frame sent on release predates the reported state');
  for (const frame of [held[1], newest]) assert.equal(receiver.release(frame.deliveryId), true);
  receiver.send(connection, 'exit');
  assert.deepEqual(await done, [0, null]);
});
