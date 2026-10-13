/** Exercise the native producer in a separate process using real shared resources. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageRoot } from './sdk-fixture.mjs';
import { createBudget, createReceiver, getAdapter } from './sdk-fixture.mjs';
import { displayAdapter, readSharedFrame } from './gpu-fixture.mjs';
const allocationBytes = 16384;
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'kit-render-transport-'));
after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
const output = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`);
const executable = join(temporary, `transport-producer${process.platform === 'win32' ? '.exe' : ''}`);
const compiler = process.platform === 'darwin' ? 'clang++' : 'cl';
const include = join(packageRoot, 'include'), source = join(root, 'test/producer.cc');
const args = process.platform === 'darwin'
  ? ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17', '-I' + include, source, join(output, 'libdsh_frame_forwarding_sdk.a'), '-framework', 'IOSurface', '-framework', 'CoreFoundation', '-lbsm', '-o', executable]
  : ['/nologo', '/std:c++17', '/EHsc', '/MD', '/I' + include, source, join(output, 'dsh_frame_forwarding_sdk.lib'), '/Fo' + temporary + '/', '/Fe:' + executable, '/link', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib'];
const build = spawnSync(compiler, args, { cwd: temporary, encoding: 'utf8', timeout: 30000 });
assert.equal(build.error, undefined, String(build.error));
assert.equal(build.signal, null, build.stdout + build.stderr);
assert.equal(build.status, 0, build.stdout + build.stderr);
function session(t, options = {}) {
  const queued = [], waiters = [];
  const receiver = createReceiver({ maxFrames: 1, maxBytes: options.maxBytes ?? allocationBytes, budget: options.budget ?? createBudget(allocationBytes), displayAdapter: options.displayAdapter ?? displayAdapter, readbackTimeoutMs: 10000 }, event => {
    const waiter = waiters.shift(); if (waiter) waiter(event); else queued.push(event);
  });
  const child = spawn(executable, [receiver.endpoint], { stdio: ['ignore', 'ignore', 'pipe'] });
  const done = once(child, 'exit');
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  void done.catch(() => {});
  t.after(async () => {
    try { if (child.exitCode === null && child.signalCode === null) child.kill(); await done; }
    finally { await receiver.close(); }
  });
  receiver.bindProducer(options.badPid ? child.pid + 1 : child.pid);
  const next = async type => {
    while (true) {
      const event = queued.shift() ?? await new Promise(resolve => waiters.push(resolve));
      if (event.type === 'error' && type !== 'error') throw new Error(event.text + stderr);
      if (event.type === type) return event;
    }
  };
  return { receiver, child, done, next, queued };
}
test('shared frame, ordered control, release credit and duplicate release', { timeout: 10000 }, async t => {
  const s = session(t);
  const connected = await s.next('connected'); assert.equal(connected.pid, s.child.pid);
  const first = await s.next('frame');
  assert.equal(first.width, 64); assert.equal(first.height, 64);
  if (process.platform === 'win32') {
    assert.equal(first.transport, 'shared-texture');
    assert.deepEqual([...readSharedFrame(first).subarray(0, 4)], [204, 102, 51, 255]);
  } else {
    assert.equal(first.transport, 'shared-texture'); assert.equal(first.handle.length, 8);
    assert.notEqual(first.handle.readBigUInt64LE(), 0n);
  }
  assert.deepEqual(JSON.parse(first.metadata), { tile: 'test' });
  s.receiver.send('ack'); assert.deepEqual(JSON.parse((await s.next('message')).text), { applied: 1 });
  s.receiver.send('render');
  assert.equal(s.receiver.release(first.deliveryId), true); assert.equal(s.receiver.release(first.deliveryId), false);
  const second = await s.next('frame'); assert.equal(second.frameId, 2);
  s.receiver.release(second.deliveryId); s.receiver.send('exit');
  assert.deepEqual(await s.done, [0, null]);
  await s.receiver.close();
});
test('receiver rejects a producer with a different OS process identity', { timeout: 10000 }, async t => {
  const s = session(t, { badPid: true });
  assert.match((await s.next('error')).text, /identity mismatch/);
});
test('shared budget retains displayed allocations after producer close', { timeout: 10000 }, async t => {
  const budget = createBudget(allocationBytes);
  const a = session(t, { budget, maxBytes: allocationBytes }); const frame = await a.next('frame');
  a.receiver.send('exit'); await a.done; await a.receiver.close();
  const b = session(t, { budget, maxBytes: allocationBytes });
  await b.next('connected'); b.receiver.send('ack'); await b.next('message');
  assert.equal(b.queued.some(event => event.type === 'frame'), false);
  assert.equal(a.receiver.release(frame.deliveryId), true);
  const next = await b.next('frame'); b.receiver.release(next.deliveryId);
});
test('idle producer allocations consume shared budget until disconnect', { timeout: 10000 }, async t => {
  const budget = createBudget(allocationBytes);
  const a = session(t, { budget, maxBytes: allocationBytes }); const frame = await a.next('frame');
  a.receiver.release(frame.deliveryId); a.receiver.send('ack'); await a.next('message');
  const b = session(t, { budget, maxBytes: allocationBytes });
  await b.next('connected'); b.receiver.send('ack'); await b.next('message');
  assert.equal(b.queued.some(event => event.type === 'frame'), false);
  a.receiver.send('exit'); await a.done;
  const next = await b.next('frame'); b.receiver.release(next.deliveryId);
});
test('producer process death disconnects receiver and preserves the held frame', { timeout: 10000 }, async t => {
  const s = session(t); const frame = await s.next('frame');
  s.child.kill(); await s.done; await s.next('disconnected');
  assert.equal(s.receiver.release(frame.deliveryId), true);
});

test('matching the actual producer adapter selects shared textures', { timeout: 15000 }, async t => {
  const probe = session(t); const frame = await probe.next('frame');
  const s = session(t, { displayAdapter: frame.adapterId });
  const shared = await s.next('frame');
  assert.equal(shared.transport, 'shared-texture');
  assert.equal(getAdapter(shared.handle), frame.adapterId);
  s.receiver.release(shared.deliveryId); probe.receiver.release(frame.deliveryId);
});

test('native readback options reject an invalid deadline', () => {
  assert.throws(() => createReceiver({ maxFrames: 1, maxBytes: allocationBytes, budget: createBudget(allocationBytes), displayAdapter: null, readbackTimeoutMs: 0 }, () => {}), /options/);
  assert.throws(() => getAdapter(Buffer.alloc(1)), /eight-byte/);
});

test('native receiver rejects an unknown frame delivery policy', () => {
  assert.throws(() => createReceiver({ maxFrames: 1, maxBytes: allocationBytes, budget: createBudget(allocationBytes),
    displayAdapter: null, readbackTimeoutMs: 10000, framePolicy: 'newest' }, () => {}), /Invalid native frame policy/);
});

test('Windows rejects a missing presentation adapter before starting a receiver', { skip: process.platform !== 'win32' }, () => {
  assert.throws(() => createReceiver({ maxFrames: 1, maxBytes: allocationBytes, budget: createBudget(allocationBytes),
    displayAdapter: null, readbackTimeoutMs: 10000 }, () => {}), /Windows requires a display adapter/);
});
