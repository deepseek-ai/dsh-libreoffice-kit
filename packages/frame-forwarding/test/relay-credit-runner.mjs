/** Dispose the private relay addon after real GPU ownership checks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { displayAdapter, readSharedFrame } from './gpu-fixture.mjs';

const temporary = process.argv[2];
const binding = createRequire(import.meta.url)(join(temporary, 'prebuilds', `win32-${process.arch}`, 'frame-forwarding.node'));
const { createProducer } = await import(pathToFileURL(join(temporary, 'index.mjs')).href);
const bytes = 64 * 64 * 4, options = { timeout: 15000 };
async function until(t, condition) {
  while (!condition()) await delay(5, undefined, { signal: t.signal });
}
function session(t, { latest = true, maxFrames = 1, maxBytes = (2 * maxFrames + 2) * bytes, budget = binding.createBudget(maxBytes) } = {}) {
  binding.control(0);
  const frames = [], errors = [], messages = [], held = new Set();
  const { native, tx } = binding.create(maxFrames, maxBytes, event => {
    if (event.type === 'frame') { frames.push(event); held.add(event.deliveryId); }
    else if (event.type === 'failed' || event.type === 'drain-blocked' || (event.type === 'disconnected' && event.text)) errors.push(event.text);
    else if (event.type === 'message') messages.push(event.text);
  }, budget, displayAdapter, 10000, latest);
  const producer = createProducer({ tx, maxPendingOperations: 16, operationTimeoutMs: 10000 }, event => {
    if (event.type === 'error') errors.push(event.text);
  });
  void producer.ready.catch(() => {});
  let closed;
  const close = () => closed ??= producer.close().then(() => binding.close(native));
  const release = frame => { const result = binding.release(native, frame.deliveryId); if (result) held.delete(frame.deliveryId); return result; };
  t.after(async () => {
    binding.control(0);
    try { await close(); }
    finally { for (const id of held) binding.release(native, id); }
  });
  return { native, producer, frames, errors, budget, close, release,
    used: () => binding.budgetUsed(budget),
    async next(index) {
      await until(t, () => frames.length > index || errors.length > 0);
      assert.deepEqual(errors, []);
      return frames[index];
    },
    async send(id, color = id, width = 64, height = 64, latest = false) {
      await producer.ready;
      const surface = await producer.acquire(width, height);
      const pixels = Buffer.alloc(width * height * 4);
      for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([0, 0, color, 255], offset);
      await surface.writeBgra(pixels, width * 4);
      await (latest ? surface.submitLatest(id, JSON.stringify({ color })) : surface.submit(id, JSON.stringify({ color })));
    },
    sendLatest(id) { return this.send(id, id, 64, 64, true); },
    async barrier() {
      const text = String(messages.length);
      await producer.send(text);
      await until(t, () => messages.includes(text));
    },
  };
}

test('source fence gates release while upload and Electron ownership do not', options, async t => {
  const s = session(t), before = binding.stats();
  binding.control(3);
  await s.send(7);
  await until(t, () => binding.stats().copies > before.copies);
  let acquired = false;
  const pending = s.producer.acquire(64, 64).then(surface => { acquired = true; return surface; });
  await s.barrier();
  assert.equal(acquired, false);
  assert.equal(binding.stats().sourceReady, before.sourceReady);
  binding.control(2);
  const surface = await pending;
  assert.equal(s.frames.length, 0);
  assert.equal(binding.stats().uploads, before.uploads);
  await surface.discard();
  binding.control(0);
  const frame = await s.next(0);
  const reusable = await s.producer.acquire(64, 64);
  await reusable.discard();
  assert.equal(s.release(frame), true);
});

test('latest replacement and late releases keep a reused producer ID independent', options, async t => {
  const s = session(t), before = binding.stats();
  await s.send(7, 11);
  const first = await s.next(0);
  await s.send(7, 22);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 2);
  await s.send(7, 33);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 3);
  assert.equal(s.frames.length, 1);
  assert.deepEqual([...readSharedFrame(first).subarray(0, 4)], [0, 0, 11, 255]);
  assert.equal(s.release(first), true);
  const newest = await s.next(1);
  assert.equal(newest.frameId, 7);
  assert.ok(newest.deliveryId > first.deliveryId);
  assert.equal(JSON.parse(newest.metadata).color, 33);
  assert.deepEqual([...readSharedFrame(newest).subarray(0, 4)], [0, 0, 33, 255]);
  assert.equal(s.release(first), false);
  assert.equal(s.used(), 4 * bytes);
  await s.close();
  assert.equal(s.used(), bytes);
  assert.equal(s.release(newest), true);
  assert.equal(s.used(), 0);
  assert.equal(s.release(newest), false);
});

test('ordered delivery preserves each independently requested frame', options, async t => {
  const s = session(t, { latest: false }), before = binding.stats();
  await s.send(10);
  const first = await s.next(0);
  await s.send(20);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 2);
  await s.send(30);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 3);
  await s.send(40);
  await s.barrier();
  assert.equal(s.frames.length, 1);
  assert.equal(s.release(first), true);
  for (let index = 1; index <= 3; ++index) {
    const frame = await s.next(index);
    assert.equal(frame.frameId, (index + 1) * 10);
    assert.equal(s.release(frame), true);
  }
});

test('ordered delivery keeps requested frames and presents only the newest staged replaceable frame', options, async t => {
  const s = session(t, { latest: false }), before = binding.stats();
  await s.send(10);
  const first = await s.next(0);
  await s.sendLatest(20);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 2);
  await s.sendLatest(30);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 3);
  await s.send(40);
  await until(t, () => binding.stats().sourceReady >= before.sourceReady + 4);
  await s.sendLatest(50);
  await s.barrier();
  assert.equal(s.frames.length, 1);
  assert.equal(s.release(first), true);
  const delivered = [];
  for (let index = 1; index <= 3; ++index) {
    const frame = await s.next(index);
    delivered.push(frame.frameId);
    assert.deepEqual([...readSharedFrame(frame).subarray(0, 4)], [0, 0, frame.frameId, 255]);
    assert.equal(s.release(frame), true);
  }
  assert.deepEqual(delivered, [30, 40, 50]);
  await s.barrier();
  assert.equal(s.frames.length, 4);
});

test('three source allocations and independent relay pools fit exactly eight frames of storage', options, async t => {
  const s = session(t, { maxFrames: 3 });
  await s.producer.ready;
  const surfaces = [];
  for (let index = 0; index < 3; ++index) surfaces.push(await s.producer.acquire(64, 64));
  assert.equal(s.used(), 8 * bytes);
  for (const surface of surfaces) await surface.discard();
  await s.close();
  assert.equal(s.used(), 0);
});

test('relay rejects a frame that exceeds its share of the fixed storage budget', options, async t => {
  const s = session(t, { maxFrames: 3, maxBytes: 8 * bytes - 1 });
  await s.producer.ready;
  await assert.rejects(s.producer.acquire(64, 64), /closed|disconnected/);
  await until(t, () => s.errors.some(error => /Invalid frame-forwarding allocation request/.test(error)));
  assert.ok(s.errors.some(error => /Invalid frame-forwarding allocation request/.test(error)));
  await s.close();
  assert.equal(s.used(), 0);
});

test('resize retires source allocations without freeing held targets and supports equal-byte dimensions', options, async t => {
  const s = session(t, { maxFrames: 3 });
  await s.send(7, 11);
  const first = await s.next(0);
  await s.send(7, 22, 64, 32);
  const resized = await s.next(1);
  assert.equal(resized.height, 32);
  assert.deepEqual([...readSharedFrame(first).subarray(0, 4)], [0, 0, 11, 255]);
  assert.equal(s.release(first), true);
  assert.equal(s.release(resized), true);
  await s.send(7, 33, 32, 128);
  const reshaped = await s.next(2);
  assert.equal(reshaped.width, 32);
  assert.equal(reshaped.height, 128);
  assert.deepEqual([...readSharedFrame(reshaped).subarray(0, 4)], [0, 0, 33, 255]);
  assert.ok(s.used() <= 8 * bytes);
  await s.close();
  assert.equal(s.release(reshaped), true);
  assert.equal(s.used(), 0);
});

test('a replacement receiver shares the budget while the old delivered frame survives close', options, async t => {
  const budget = binding.createBudget(8 * bytes);
  const first = session(t, { budget });
  await first.send(1);
  const old = await first.next(0);
  await first.close();
  assert.equal(first.used(), bytes);
  const replacement = session(t, { budget });
  await replacement.send(1, 99);
  const next = await replacement.next(0);
  assert.equal(first.release(old), true);
  assert.equal(first.release(old), false);
  assert.deepEqual([...readSharedFrame(next).subarray(0, 4)], [0, 0, 99, 255]);
  await replacement.close();
  assert.equal(replacement.release(next), true);
  assert.equal(replacement.used(), 0);
});
