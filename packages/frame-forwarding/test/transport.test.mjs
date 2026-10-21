/** Exercise channels and their producer connections across separate processes using real shared resources. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { packageRoot } from './sdk-fixture.mjs';
import { createBudget, createReceiver, getAdapter } from './sdk-fixture.mjs';
import { displayAdapter, hardwareAdapters, otherAdapter, readSharedFrame } from './gpu-fixture.mjs';
const allocationBytes = 16384;
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'kit-render-transport-'));
after(() => rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
const output = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`);
const suffix = process.platform === 'win32' ? '.exe' : '';
const executable = join(temporary, `transport-producer${suffix}`), peer = join(temporary, `compat-peer${suffix}`);
const include = join(packageRoot, 'include'), source = join(root, 'test/producer.cc');
function compile(sources, target, extra = []) {
  const args = process.platform === 'darwin'
    ? ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17', '-I' + include, '-I' + join(root, 'src'), ...sources, ...extra,
      '-framework', 'IOSurface', '-framework', 'CoreFoundation', '-lbsm', '-o', target]
    : ['/nologo', '/std:c++17', '/EHsc', '/MD', '/I' + include, '/I' + join(root, 'src'), ...sources, ...extra, '/Fo' + temporary + '/', '/Fe:' + target,
      '/link', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib'];
  const build = spawnSync(process.platform === 'darwin' ? 'clang++' : 'cl', args, { cwd: temporary, encoding: 'utf8', timeout: 60000 });
  assert.equal(build.error, undefined, String(build.error));
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
}
compile([source, join(output, process.platform === 'darwin' ? 'libdsh_frame_forwarding_sdk.a' : 'dsh_frame_forwarding_sdk.lib')], executable);
compile([join(root, 'test/compat-peer.cc'), join(root, 'src/transport.cc')], peer);

/** A channel and its ordered event queue. */
function channel(t, options = {}) {
  const queued = [], waiters = [];
  const receiver = createReceiver({ maxFrames: 1, maxBytes: options.maxBytes ?? allocationBytes, budget: options.budget ?? createBudget(allocationBytes), displayAdapter: options.displayAdapter ?? displayAdapter, readbackTimeoutMs: 10000 }, event => {
    const waiter = waiters.shift(); if (waiter) waiter(event); else queued.push(event);
  });
  t.after(() => receiver.close());
  const next = async (type, matches = () => true) => {
    while (true) {
      const event = queued.shift() ?? await new Promise(resolve => waiters.push(resolve));
      if (event.type === 'failed') throw new Error(event.text);
      if (event.type === type && matches(event)) return event;
    }
  };
  return { receiver, next, queued };
}
/** A separate producer process holding a copy of the TX credential. */
function producer(t, tx, timeoutMs) {
  const child = spawn(executable, timeoutMs === undefined ? [tx] : [tx, String(timeoutMs)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const done = once(child, 'exit');
  void done.catch(() => {});
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await done; });
  return { child, done, connected: () => stdout.includes('connected'), stderr: () => stderr };
}
const quiet = async (s, ms = 300) => { await delay(ms); return s.queued.filter(event => event.type === 'connected').length; };

test('a producer in another process connects with a copied TX credential, without PID binding', { timeout: 10000 }, async t => {
  const s = channel(t);
  const p = producer(t, s.receiver.tx);
  const connected = await s.next('connected'); assert.equal(connected.pid, p.child.pid); assert.equal(connected.connectionId, 1);
  const first = await s.next('frame');
  assert.equal(first.connectionId, 1); assert.equal(first.width, 64); assert.equal(first.height, 64);
  assert.equal(first.transport, 'shared-texture');
  if (process.platform === 'win32') assert.deepEqual([...readSharedFrame(first).subarray(0, 4)], [204, 102, 51, 255]);
  else { assert.equal(first.handle.length, 8); assert.notEqual(first.handle.readBigUInt64LE(), 0n); }
  assert.deepEqual(JSON.parse(first.metadata), { tile: 'test' });
  s.receiver.send(1, 'ack'); assert.deepEqual(JSON.parse((await s.next('message')).text), { applied: 1 });
  s.receiver.send(1, 'render');
  assert.equal(s.receiver.release(first.deliveryId), true); assert.equal(s.receiver.release(first.deliveryId), false);
  const second = await s.next('frame'); assert.equal(second.frameId, 2);
  s.receiver.release(second.deliveryId); s.receiver.send(1, 'exit');
  assert.deepEqual(await p.done, [0, null]);
  assert.equal((await s.next('disconnected')).text, undefined);
  await s.next('drained');
  assert.throws(() => s.receiver.send(1, 'ack'), /not active/);
});

test('a wrong TX credential is refused without affecting the connected producer', { timeout: 10000 }, async t => {
  const s = channel(t);
  producer(t, s.receiver.tx); await s.next('connected');
  const frame = await s.next('frame');
  const forged = s.receiver.tx.replace(/\|([0-9a-f]{64})\|/, (_match, secret) => `|${secret.startsWith('0') ? '1' : '0'}${secret.slice(1)}|`);
  const intruder = producer(t, forged);
  assert.match((await s.next('rejected')).text, /invalid-credential/);
  assert.deepEqual(await intruder.done, [3, null]); assert.match(intruder.stderr(), /credential was rejected/);
  s.receiver.send(1, 'ack'); await s.next('message');
  s.receiver.release(frame.deliveryId);
});

test('a candidate is refused as busy while a producer is connected', { timeout: 10000 }, async t => {
  const s = channel(t);
  producer(t, s.receiver.tx); await s.next('connected');
  const frame = await s.next('frame');
  const second = producer(t, s.receiver.tx);
  assert.match((await s.next('rejected')).text, /channel-busy/);
  assert.deepEqual(await second.done, [3, null]); assert.match(second.stderr(), /^channel-busy/m);
  s.receiver.release(frame.deliveryId);
});

test('a successor waits until every frame of the previous connection is released, and IDs reused by it stay separate', { timeout: 15000 }, async t => {
  const s = channel(t);
  const a = producer(t, s.receiver.tx); await s.next('connected');
  const held = await s.next('frame');
  s.receiver.send(1, 'exit'); await a.done; await s.next('disconnected');
  const b = producer(t, s.receiver.tx);
  assert.equal(await quiet(s), 0); assert.equal(b.connected(), false);
  assert.throws(() => s.receiver.send(1, 'render'), /not active/);
  assert.equal(s.receiver.release(held.deliveryId), true);
  await s.next('drained', event => event.connectionId === 1);
  const successor = await s.next('connected'); assert.equal(successor.connectionId, 2); assert.equal(successor.pid, b.child.pid);
  const frame = await s.next('frame');
  // The successor reuses frame and allocation IDs; its delivery and connection identify it.
  assert.equal(frame.frameId, held.frameId); assert.equal(frame.connectionId, 2); assert.ok(frame.deliveryId > held.deliveryId);
  assert.equal(s.receiver.release(held.deliveryId), false);
  s.receiver.send(2, 'ack'); await s.next('message', event => event.connectionId === 2);
  s.receiver.release(frame.deliveryId);
});

test('after a producer crash the successor takes over once the crashed connection drains', { timeout: 15000 }, async t => {
  const s = channel(t);
  const a = producer(t, s.receiver.tx); await s.next('connected');
  const held = await s.next('frame');
  a.child.kill(); await a.done;
  assert.match((await s.next('disconnected')).text, /connection lost/);
  const b = producer(t, s.receiver.tx);
  assert.equal(await quiet(s), 0);
  s.receiver.release(held.deliveryId);
  await s.next('drained', event => event.connectionId === 1);
  assert.equal((await s.next('connected')).pid, b.child.pid);
  s.receiver.release((await s.next('frame', event => event.connectionId === 2)).deliveryId);
});

test('while a connection drains one successor waits and further candidates are refused as busy', { timeout: 15000 }, async t => {
  const s = channel(t);
  const a = producer(t, s.receiver.tx); await s.next('connected');
  const held = await s.next('frame');
  s.receiver.send(1, 'exit'); await a.done; await s.next('disconnected');
  const waiting = producer(t, s.receiver.tx);
  await delay(300);
  const third = producer(t, s.receiver.tx);
  assert.match((await s.next('rejected')).text, /channel-busy/);
  assert.deepEqual(await third.done, [3, null]);
  s.receiver.release(held.deliveryId);
  assert.equal((await s.next('connected')).pid, waiting.child.pid);
  s.receiver.release((await s.next('frame', event => event.connectionId === 2)).deliveryId);
});

test('a waiting successor whose deadline passes gives up its place to the next one', { timeout: 15000 }, async t => {
  const s = channel(t);
  const a = producer(t, s.receiver.tx); await s.next('connected');
  const held = await s.next('frame');
  s.receiver.send(1, 'exit'); await a.done; await s.next('disconnected');
  const impatient = producer(t, s.receiver.tx, 300);
  assert.deepEqual(await impatient.done, [3, null]); assert.match(impatient.stderr(), /cancelled or timed out/);
  await delay(300);
  const patient = producer(t, s.receiver.tx);
  await delay(300);
  s.receiver.release(held.deliveryId);
  assert.equal((await s.next('connected')).pid, patient.child.pid);
  s.receiver.release((await s.next('frame', event => event.connectionId === 2)).deliveryId);
});

test('closing the channel refuses its waiting successor and withdraws the TX credential', { timeout: 15000 }, async t => {
  const s = channel(t);
  const a = producer(t, s.receiver.tx); await s.next('connected');
  const held = await s.next('frame');
  s.receiver.send(1, 'exit'); await a.done; await s.next('disconnected');
  const waiting = producer(t, s.receiver.tx);
  await delay(300);
  const closing = s.receiver.close();
  assert.deepEqual(await waiting.done, [3, null]); assert.match(waiting.stderr(), /channel is closed/);
  await closing;
  // Frames delivered before close stay owned until released.
  assert.equal(s.receiver.release(held.deliveryId), true);
  const late = producer(t, s.receiver.tx, 1000);
  assert.deepEqual(await late.done, [3, null]);
});

/** A peer process that publishes a channel; resolves with the line it prints first. */
async function publishedPeer(t, mode) {
  const receiverPeer = spawn(peer, [mode], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  // 'close' follows the last output; 'exit' can precede it.
  const exited = once(receiverPeer, 'close');
  let stdout = '';
  receiverPeer.stdout.on('data', chunk => { stdout += chunk; });
  receiverPeer.stderr.on('data', chunk => { stdout += chunk; });
  t.after(async () => { if (receiverPeer.exitCode === null) receiverPeer.kill(); await exited; });
  while (!stdout.includes('\n')) await once(receiverPeer.stdout, 'data');
  return { line: stdout.slice(0, stdout.indexOf('\n')).trim(), exited, stdout: () => stdout };
}

test('channels refuse producers without transferable credentials or at another protocol version, and producers refuse receivers that predate them', { timeout: 15000 }, async t => {
  const s = channel(t);
  const legacy = spawnSync(peer, ['legacy-producer', s.receiver.tx], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stdout, /^goodbye transferable-tx-required/m);
  assert.match((await s.next('rejected')).text, /transferable-tx-required/);
  // A 0.2.2 producer sends Windows handles it duplicated into the receiver.
  const transferable = spawnSync(peer, ['transferable-producer', s.receiver.tx], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(transferable.status, 0, transferable.stderr);
  assert.match(transferable.stdout, /^goodbye producer-local-handles-required/m);
  assert.match((await s.next('rejected')).text, /producer-local-handles-required/);
  const future = spawnSync(peer, ['future-producer', s.receiver.tx], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(future.status, 0, future.stderr);
  assert.match(future.stdout, /^goodbye protocol-mismatch: producer version 2, receiver version 1$/m);
  assert.equal((await s.next('rejected')).text, 'protocol-mismatch: producer version 2, receiver version 1');
  const legacyReceiver = await publishedPeer(t, 'legacy-receiver');
  const p = producer(t, legacyReceiver.line);
  assert.deepEqual(await p.done, [3, null]); assert.match(p.stderr(), /does not support transferable TX credentials/);
  // A 0.2.2 receiver would read the producer's handle values as handles of its own.
  const unechoing = await publishedPeer(t, 'unechoing-receiver');
  const current = producer(t, unechoing.line);
  assert.deepEqual(await current.done, [3, null]); assert.match(current.stderr(), /does not accept producer-local handles/);
});

test('a producer cannot name a receiver handle: the connection closes and the receiver handle stays open', { timeout: 20000, skip: process.platform !== 'win32' }, async t => {
  const receiver = await publishedPeer(t, 'sentinel-receiver');
  const [tx, sentinel] = receiver.line.split(' ');
  const forged = spawnSync(peer, ['forged-producer', tx, sentinel], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(forged.status, 0, forged.stdout + forged.stderr);
  assert.match(forged.stdout, /^closed$/m);
  await receiver.exited;
  assert.match(receiver.stdout(), /^refused sentinel-valid$/m);
  const s = channel(t);
  const value = spawnSync(peer, ['forged-producer', s.receiver.tx, '0x3ffffffc'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(value.status, 0, value.stdout + value.stderr);
  await s.next('connected');
  assert.match((await s.next('disconnected')).text, /sent a handle it does not own/);
});

test('repeated handoffs return every allocation to the shared budget', { timeout: 30000 }, async t => {
  const budget = createBudget(allocationBytes);
  const s = channel(t, { budget });
  for (let round = 1; round <= 5; ++round) {
    const p = producer(t, s.receiver.tx);
    assert.equal((await s.next('connected')).connectionId, round);
    const frame = await s.next('frame', event => event.connectionId === round);
    s.receiver.send(round, 'exit'); await p.done; await s.next('disconnected');
    s.receiver.release(frame.deliveryId); await s.next('drained', event => event.connectionId === round);
  }
  // A channel sharing the budget can still allocate all of it.
  const other = channel(t, { budget });
  const p = producer(t, other.receiver.tx);
  const frame = await other.next('frame'); other.receiver.release(frame.deliveryId);
  other.receiver.send(1, 'exit'); await p.done;
});

test('shared budget retains displayed allocations after producer close', { timeout: 10000 }, async t => {
  const budget = createBudget(allocationBytes);
  const a = channel(t, { budget }); const pa = producer(t, a.receiver.tx); const frame = await a.next('frame');
  a.receiver.send(1, 'exit'); await pa.done; await a.receiver.close();
  const b = channel(t, { budget }); producer(t, b.receiver.tx);
  await b.next('connected'); b.receiver.send(1, 'ack'); await b.next('message');
  assert.equal(b.queued.some(event => event.type === 'frame'), false);
  assert.equal(a.receiver.release(frame.deliveryId), true);
  const next = await b.next('frame'); b.receiver.release(next.deliveryId);
});

test('trimming returns idle producer allocations to the shared budget without disconnecting', { timeout: 10000 }, async t => {
  const budget = createBudget(allocationBytes);
  const a = channel(t, { budget }); const pa = producer(t, a.receiver.tx); const frame = await a.next('frame');
  a.receiver.release(frame.deliveryId); a.receiver.send(1, 'ack'); await a.next('message');
  const b = channel(t, { budget }); producer(t, b.receiver.tx);
  await b.next('connected'); b.receiver.send(1, 'ack'); await b.next('message');
  assert.equal(b.queued.some(event => event.type === 'frame'), false);
  a.receiver.send(1, 'trim'); await a.next('message');
  const next = await b.next('frame'); b.receiver.release(next.deliveryId);
  assert.equal(a.queued.some(event => event.type === 'disconnected'), false);
  a.receiver.send(1, 'exit'); await pa.done;
});

for (const path of ['shared texture', 'relay']) {
  const skip = process.platform !== 'win32' || (path === 'relay' && !otherAdapter);
  test(`trimming frees the idle textures through the ${path} path, which D3D11 otherwise keeps until the next flush`, { timeout: 10000, skip }, async t => {
    // A display adapter other than the producer's selects the relay, whose readback imports the producer's texture
    // and whose budget also holds the relay copies of each source.
    const relay = { displayAdapter: otherAdapter, maxBytes: 4 * allocationBytes, budget: createBudget(4 * allocationBytes) };
    const s = channel(t, path === 'relay' ? relay : {}); const p = producer(t, s.receiver.tx);
    const usage = async () => { s.receiver.send(1, 'usage'); return JSON.parse((await s.next('message')).text).usage; };
    const frame = await s.next('frame');
    s.receiver.release(frame.deliveryId); s.receiver.send(1, 'ack'); await s.next('message');
    if (!hardwareAdapters.includes(frame.adapterId)) { t.skip('the producer renders on a software adapter'); s.receiver.send(1, 'exit'); await p.done; return; }
    const held = await usage();
    s.receiver.send(1, 'trim'); await s.next('message');
    let freed = await usage();
    for (let attempt = 0; attempt < 20 && freed >= held; ++attempt) { await delay(100); freed = await usage(); }
    assert.ok(freed < held, `the producer still uses ${held} bytes of video memory after trimming`);
    s.receiver.send(1, 'exit'); await p.done;
  });
}

test('idle producer allocations consume shared budget until disconnect', { timeout: 10000 }, async t => {
  const budget = createBudget(allocationBytes);
  const a = channel(t, { budget }); const pa = producer(t, a.receiver.tx); const frame = await a.next('frame');
  a.receiver.release(frame.deliveryId); a.receiver.send(1, 'ack'); await a.next('message');
  const b = channel(t, { budget }); producer(t, b.receiver.tx);
  await b.next('connected'); b.receiver.send(1, 'ack'); await b.next('message');
  assert.equal(b.queued.some(event => event.type === 'frame'), false);
  a.receiver.send(1, 'exit'); await pa.done;
  const next = await b.next('frame'); b.receiver.release(next.deliveryId);
});

test('matching the actual producer adapter selects shared textures', { timeout: 15000 }, async t => {
  const probe = channel(t); producer(t, probe.receiver.tx); const frame = await probe.next('frame');
  const s = channel(t, { displayAdapter: frame.adapterId }); producer(t, s.receiver.tx);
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
