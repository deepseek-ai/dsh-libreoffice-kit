/** Real Node producer ownership, cancellation, and receiver-credit integration. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createBudget, createProducer, createReceiver } from './sdk-fixture.mjs';
import { displayAdapter, readSharedFrame } from './gpu-fixture.mjs';

// GPU device creation and Worker teardown share the native CI lane's host resources.
const options = { timeout: 30000 };
const maxBytes = 65536;

function inbox(signal) {
  const queued = [], waiters = [];
  const history = [];
  function push(event) {
    history.push(event);
    const index = waiters.findIndex(waiter => waiter.type === event.type);
    if (index < 0) queued.push(event);
    else waiters.splice(index, 1)[0].resolve(event);
    if (event.type === 'error' || event.type === 'disconnected' || event.type === 'closed') {
      for (const waiter of waiters.splice(0)) waiter.reject(new Error(event.text ?? event.type));
    }
  }
  signal.addEventListener('abort', () => {
    for (const waiter of waiters.splice(0)) waiter.reject(signal.reason);
  }, { once: true });
  function next(type) {
    const index = queued.findIndex(event => event.type === type);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
    const terminal = queued.find(event => ['error', 'disconnected', 'closed'].includes(event.type));
    if (terminal) return Promise.reject(new Error(terminal.text ?? terminal.type));
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => waiters.push({ type, resolve, reject }));
  }
  return { push, next, history };
}

function session(t, configuration = {}) {
  const received = inbox(t.signal), incoming = inbox(t.signal);
  const held = new Set();
  const bytes = configuration.maxBytes ?? maxBytes;
  const receiver = createReceiver({
    maxFrames: configuration.maxFrames ?? 1, maxBytes: bytes, budget: configuration.budget ?? createBudget(bytes),
    displayAdapter, readbackTimeoutMs: 10000,
  }, event => {
    if (event.type === 'frame') held.add(event.deliveryId);
    received.push(event);
  });
  let producer;
  t.after(async () => {
    try {
      if (producer) {
        await producer.close();
        await producer.closed;
      }
    } finally {
      for (const deliveryId of held) receiver.release(deliveryId);
      await receiver.close();
    }
  });
  producer = createProducer({
    endpoint: receiver.endpoint,
    maxPendingOperations: configuration.maxPendingOperations ?? 16,
    operationTimeoutMs: configuration.operationTimeoutMs ?? 10000,
  }, event => {
    incoming.push(event);
    configuration.onEvent?.(event);
  });
  // Rejected readiness is also inspected by the tests that deliberately interrupt binding.
  void producer.ready.catch(() => {});
  if (configuration.bind !== false) receiver.bindProducer(configuration.pid ?? process.pid);
  return { producer, receiver, received, incoming };
}

function observe(promise) {
  return promise.then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));
}

async function barrier(s, value) {
  const text = JSON.stringify({ barrier: value });
  await s.producer.send(text);
  assert.equal((await s.received.next('message')).text, text);
}

test('Node producer authenticates its process and delivers control in both directions', options, async t => {
  const s = session(t);
  await s.producer.ready;
  assert.equal((await s.received.next('connected')).pid, process.pid);
  s.receiver.send('{"resize":[64,64]}');
  assert.equal((await s.incoming.next('message')).text, '{"resize":[64,64]}');
  await barrier(s, 'applied');
  await s.producer.close();
  await s.producer.closed;
  await s.received.next('disconnected');
});

test('Node producer cannot connect under another bound process identity', options, async t => {
  const s = session(t, { pid: process.pid + 1 });
  await assert.rejects(s.producer.ready, /handshake|rejected|closed|identity/i);
  assert.match((await s.received.next('error')).text, /identity mismatch/i);
  await s.producer.closed;
});

test('CPU uploads preserve premultiplied BGRA pixels and omit row padding', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const surface = await s.producer.acquire(5, 3);
  assert.equal(surface.width, 5);
  assert.equal(surface.height, 3);
  const pixels = Buffer.alloc(72, 0xab);
  pixels.set([10, 20, 30, 255, 32, 64, 96, 128, 0, 0, 0, 0, 30, 20, 10, 0, 7, 11, 13, 255], 0);
  pixels.set([200, 100, 50, 255, 255, 0, 1, 255, 1, 2, 3, 4, 1, 2, 3, 6, 1, 2, 3, 128], 24);
  pixels.set([128, 254, 255, 255, 1, 1, 1, 1, 128, 129, 255, 128, 254, 253, 1, 254, 4, 8, 12, 0], 48);
  const expected = Buffer.concat([
    pixels.subarray(0, 20), pixels.subarray(24, 44), pixels.subarray(48, 68),
  ]);
  await surface.writeBgra(pixels, 24);
  pixels.fill(0);
  await surface.submit(1, '{"revision":1}');
  const frame = await s.received.next('frame');
  assert.equal(frame.width, 5);
  assert.equal(frame.height, 3);
  assert.equal(frame.metadata, '{"revision":1}');
  if (process.platform === 'win32') {
    assert.deepEqual(readSharedFrame(frame), expected);
  } else {
    assert.equal(frame.transport, 'shared-texture');
    assert.equal(frame.handle.length, 8);
  }
  assert.equal(s.receiver.release(frame.deliveryId), true);
});

test('an unreleased frame retains its credit while control remains responsive', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const first = await s.producer.acquire(64, 64);
  await first.writeBgra(Buffer.alloc(64 * 64 * 4, 255), 256);
  await first.submit(1, '{}');
  const frame = await s.received.next('frame');
  let acquired = false;
  const pending = observe(s.producer.acquire(64, 64).then(surface => { acquired = true; return surface; }));
  await barrier(s, 'frame-held');
  assert.equal(acquired, false);
  assert.equal(s.receiver.release(frame.deliveryId), true);
  assert.equal(s.receiver.release(frame.deliveryId), false);
  const next = await pending;
  assert.equal(next.status, 'fulfilled');
  await next.value.discard();
});

test('shared target textures remain stable while held and reuse only after release', { ...options, skip: process.platform !== 'win32' }, async t => {
  const s = session(t, { maxFrames: 2, maxBytes: 131072 });
  await s.producer.ready;
  async function render(id, width, red) {
    const surface = await s.producer.acquire(width, 64);
    const pixels = Buffer.alloc(width * 64 * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([0, 0, red, 255], offset);
    await surface.writeBgra(pixels, width * 4);
    await surface.submit(id, '{}');
    return s.received.next('frame');
  }
  const first = await render(1, 64, 31);
  const second = await render(2, 64, 63);
  assert.notDeepEqual(first.handle, second.handle);
  assert.deepEqual([...readSharedFrame(first).subarray(0, 4)], [0, 0, 31, 255]);
  assert.deepEqual([...readSharedFrame(second).subarray(0, 4)], [0, 0, 63, 255]);
  assert.equal(s.receiver.release(first.deliveryId), true);
  const third = await render(3, 64, 95);
  assert.equal(third.sourceKeyedMutex, true);
  assert.deepEqual([...readSharedFrame(third).subarray(0, 4)], [0, 0, 95, 255]);
  assert.deepEqual([...readSharedFrame(second).subarray(0, 4)], [0, 0, 63, 255]);
  s.receiver.release(second.deliveryId);
  s.receiver.release(third.deliveryId);
  const resized = await render(4, 32, 127);
  assert.equal(readSharedFrame(resized).length, 32 * 64 * 4);
  await s.producer.close();
  await s.received.next('disconnected');
  await s.receiver.close();
  assert.deepEqual([...readSharedFrame(resized).subarray(0, 4)], [0, 0, 127, 255]);
  assert.equal(s.receiver.release(resized.deliveryId), true);
});

test('pending acquire does not block discard and a consumed lease cannot mutate its replacement', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const first = await s.producer.acquire(64, 64);
  let acquired = false;
  const pending = observe(s.producer.acquire(64, 64).then(surface => { acquired = true; return surface; }));
  await barrier(s, 'lease-held');
  assert.equal(acquired, false);
  await first.discard();
  const next = await pending;
  assert.equal(next.status, 'fulfilled');
  assert.notEqual(first, next.value);
  await assert.rejects(async () => first.discard(), /consumed|released|lease|acquired|discard/i);
  await assert.rejects(async () => first.writeBgra(Buffer.alloc(16384), 256), /consumed|released|lease|acquired/i);
  await next.value.writeBgra(Buffer.alloc(16384, 255), 256);
  await next.value.submit(2, '{}');
  assert.equal((await s.received.next('frame')).frameId, 2);
});

test('a full operations queue still accepts the discard needed to satisfy a pending acquire', options, async t => {
  const s = session(t, { maxPendingOperations: 1 });
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  const pending = observe(s.producer.acquire(64, 64));
  await assert.rejects(async () => s.producer.send('{}'), /queue|pending|capacity|limit/i);
  await surface.discard();
  const next = await pending;
  assert.equal(next.status, 'fulfilled');
  await next.value.discard();
});

test('simultaneous acquisitions of different dimensions do not cancel each other', options, async t => {
  const s = session(t, { maxFrames: 2, maxBytes: 2 * maxBytes });
  await s.producer.ready;
  const [large, small] = await Promise.all([s.producer.acquire(64, 64), s.producer.acquire(32, 32)]);
  assert.equal(large.width, 64);
  assert.equal(small.width, 32);
  await large.discard();
  await small.discard();
});

test('submit consumes a lease and concurrent operations cannot reuse it', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  const submitted = observe(surface.submit(1, '{}'));
  await assert.rejects(async () => surface.submit(2, '{}'), /busy|pending|consumed|lease|acquired/i);
  assert.equal((await submitted).status, 'fulfilled');
  await s.received.next('frame');
  await assert.rejects(async () => surface.discard(), /consumed|released|lease|acquired/i);
  await assert.rejects(async () => surface.submit(3, '{}'), /consumed|released|lease|acquired/i);
});

test('independent producers retain independent surface and frame credits', options, async t => {
  const first = session(t), second = session(t);
  await Promise.all([first.producer.ready, second.producer.ready]);
  const a = await first.producer.acquire(64, 64), b = await second.producer.acquire(64, 64);
  await a.writeBgra(Buffer.alloc(16384, 255), 256);
  await b.writeBgra(Buffer.alloc(16384), 256);
  await a.submit(1, '{"owner":"a"}');
  await b.submit(1, '{"owner":"b"}');
  const frameA = await first.received.next('frame'), frameB = await second.received.next('frame');
  assert.equal(frameA.metadata, '{"owner":"a"}');
  assert.equal(frameB.metadata, '{"owner":"b"}');
  first.receiver.release(frameA.deliveryId);
  const replacement = await first.producer.acquire(64, 64);
  await replacement.discard();
  let acquiredB = false;
  const pendingB = observe(second.producer.acquire(64, 64).then(surface => { acquiredB = true; return surface; }));
  await barrier(second, 'second-held');
  assert.equal(acquiredB, false);
  second.receiver.release(frameB.deliveryId);
  const releasedB = await pendingB;
  assert.equal(releasedB.status, 'fulfilled');
  await releasedB.value.discard();
});

test('bounded operations queue rejects excess work before binding without dropping accepted commands', options, async t => {
  const s = session(t, { bind: false, maxPendingOperations: 2 });
  const first = observe(s.producer.send('{"order":1}'));
  const second = observe(s.producer.send('{"order":2}'));
  await assert.rejects(async () => s.producer.send('{"order":3}'), /queue|pending|capacity|limit/i);
  s.receiver.bindProducer(process.pid);
  await s.producer.ready;
  assert.equal((await first).status, 'fulfilled');
  assert.equal((await second).status, 'fulfilled');
  assert.equal((await s.received.next('message')).text, '{"order":1}');
  assert.equal((await s.received.next('message')).text, '{"order":2}');
});

test('close interrupts pending binding and settles queued work before resolving', options, async t => {
  const s = session(t, { bind: false });
  const ready = observe(s.producer.ready), acquire = observe(s.producer.acquire(64, 64));
  let eventLoopRan = false;
  await new Promise(resolve => setImmediate(() => { eventLoopRan = true; resolve(); }));
  assert.equal(eventLoopRan, true);
  await s.producer.close();
  await s.producer.closed;
  assert.equal((await ready).status, 'rejected');
  assert.equal((await acquire).status, 'rejected');
  assert.equal(s.received.history.some(event => event.type === 'frame'), false);
  await assert.rejects(async () => s.producer.send('{}'), /closed|closing|stopped/i);
});

test('an acquire deadline fires while frame credit is held', options, async t => {
  const s = session(t, { operationTimeoutMs: 5000 });
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  const pending = assert.rejects(s.producer.acquire(64, 64), /timeout|timed out|deadline/i);
  await barrier(s, 'deadline-credit-held');
  await pending;
  await surface.discard();
});

test('close cancels credit waits while receiver ownership survives producer shutdown', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  await surface.writeBgra(Buffer.alloc(16384, 255), 256);
  await surface.submit(1, '{}');
  const frame = await s.received.next('frame');
  const pending = observe(s.producer.acquire(64, 64));
  await barrier(s, 'close-credit-held');
  await s.producer.close();
  await s.producer.closed;
  assert.equal((await pending).status, 'rejected');
  assert.equal(s.receiver.release(frame.deliveryId), true);
  assert.equal(s.receiver.release(frame.deliveryId), false);
});

test('close settles an in-flight CPU upload before releasing its surface', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  const pixels = Buffer.alloc(16384, 255);
  let uploadSettled = false;
  const upload = observe(surface.writeBgra(pixels, 256)).then(result => { uploadSettled = true; return result; });
  await s.producer.close();
  await s.producer.closed;
  assert.equal(uploadSettled, true);
  await upload;
  pixels.fill(0);
  await assert.rejects(async () => surface.submit(1, '{}'), /closed|closing|stopped|lease/i);
});

test('a throwing event callback does not interrupt subsequent delivery or close', options, async t => {
  const s = session(t, { onEvent(event) {
    if (event.type === 'message' && event.text === 'throw') throw new Error('Intentional producer callback failure');
  } });
  await s.producer.ready;
  s.receiver.send('throw');
  assert.equal((await s.incoming.next('message')).text, 'throw');
  s.receiver.send('continue');
  assert.equal((await s.incoming.next('message')).text, 'continue');
  await barrier(s, 'callback-survived');
  await s.producer.close();
  await s.producer.closed;
});

test('Worker termination interrupts producer binding and releases its native worker', options, async t => {
  const received = inbox(t.signal);
  const receiver = createReceiver({ maxFrames: 1, maxBytes, budget: createBudget(maxBytes), displayAdapter, readbackTimeoutMs: 10000 }, received.push);
  let worker;
  t.after(async () => {
    try { if (worker) await worker.terminate(); }
    finally { await receiver.close(); }
  });
  worker = new Worker(new URL('./node-producer-worker.mjs', import.meta.url), { workerData: { endpoint: receiver.endpoint } });
  const [message] = await once(worker, 'message', { signal: t.signal });
  assert.equal(message, 'created');
  assert.equal(await worker.terminate(), 1);
});

test('Worker termination releases idle native allocations for another producer', options, async t => {
  const budget = createBudget(maxBytes), received = inbox(t.signal);
  const receiver = createReceiver({ maxFrames: 1, maxBytes, budget, displayAdapter, readbackTimeoutMs: 10000 }, received.push);
  let worker;
  t.after(async () => {
    try { if (worker) await worker.terminate(); }
    finally { await receiver.close(); }
  });
  worker = new Worker(new URL('./node-producer-worker.mjs', import.meta.url), { workerData: { endpoint: receiver.endpoint, holdSurface: true } });
  receiver.bindProducer(process.pid);
  assert.equal((await received.next('message')).text, 'surface-held');
  assert.equal(await worker.terminate(), 1);
  await received.next('disconnected');
  const replacement = session(t, { budget });
  await replacement.producer.ready;
  const surface = await replacement.producer.acquire(64, 64);
  await surface.discard();
});

test('CPU upload arguments are checked before native buffer access', options, async t => {
  const s = session(t);
  await s.producer.ready;
  await assert.rejects(async () => s.producer.acquire(0, 64), /dimension|width|range|positive/i);
  const surface = await s.producer.acquire(64, 64);
  await assert.rejects(async () => surface.writeBgra(Buffer.alloc(4), 256), /buffer|size|length|pixel/i);
  await assert.rejects(async () => surface.writeBgra(Buffer.alloc(16384), 255), /stride|row/i);
  await assert.rejects(async () => surface.submit(0, '{}'), /frame|positive|range/i);
  await assert.rejects(async () => surface.submit(1, 'x'.repeat(16384)), /metadata|text|length|large|bytes/i);
  await surface.writeBgra(Buffer.alloc(16384, 255), 256);
  await surface.submit(1, '{}');
  assert.equal((await s.received.next('frame')).frameId, 1);
});

test('CPU producers reject engine operations without invalidating their acquired surface', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  await assert.rejects(async () => surface.render(), /engine/i);
  await assert.rejects(async () => s.producer.start({ width: 64, height: 64, generation: 1, frameIntervalMs: 16 }), /engine/i);
  await surface.writeBgra(Buffer.alloc(16384, 255), 256);
  await surface.submit(1, '{}');
  assert.equal((await s.received.next('frame')).frameId, 1);
});
