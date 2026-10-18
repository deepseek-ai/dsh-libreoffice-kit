/** Run allocation failure in a disposable process so its native addon can be removed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { displayAdapter, readSharedFrame } from './gpu-fixture.mjs';

test('shared budget survives failed delivery without collecting held frames', { timeout: 20000 }, async t => {
  const temporary = process.argv[2];
  const { createBudget, createProducer, createReceiver } = await import(pathToFileURL(join(temporary, 'index.mjs')).href);
  const budget = createBudget(98304), sessions = [];
  t.after(async () => {
    for (const session of sessions) {
      await session.producer.close();
      for (const frame of session.frames) session.receiver.release(frame.deliveryId);
      await session.receiver.close();
    }
  });
  function session(maxFrames, maxBytes) {
    const frames = [], events = [], waiters = [];
    const receiver = createReceiver({ maxFrames, maxBytes, budget, displayAdapter, readbackTimeoutMs: 10000 }, event => {
      events.push(event);
      if (event.type === 'frame') frames.push(event);
      const index = waiters.findIndex(waiter => waiter.type === event.type);
      if (index >= 0) waiters.splice(index, 1)[0].resolve(event);
    });
    const producer = createProducer({ endpoint: receiver.endpoint, maxPendingOperations: 16, operationTimeoutMs: 5000 }, () => {});
    void producer.ready.catch(() => {});
    receiver.bindProducer(process.pid);
    const result = { receiver, producer, frames, events, next(type) {
      const event = events.find(value => value.type === type);
      if (event) return Promise.resolve(event);
      return new Promise((resolve, reject) => {
        waiters.push({ type, resolve });
        t.signal.addEventListener('abort', () => reject(t.signal.reason), { once: true });
      });
    } };
    sessions.push(result);
    return result;
  }
  async function render(target, frameId, width, value) {
    const surface = await target.producer.acquire(width, 64);
    await surface.writeBgra(Buffer.alloc(width * 64 * 4, value), width * 4);
    await surface.submit(frameId, '{}');
  }
  const first = session(2, 65536);
  await first.producer.ready;
  await render(first, 1, 64, 255);
  const held = await first.next('frame');
  await render(first, 2, 64, 127);
  assert.match((await first.next('error')).text, /Cannot allocate frame-forwarding handle buffer/);
  await first.next('disconnected');
  await first.receiver.close();
  assert.equal(first.frames.length, 1);
  // The replacement needs both idle slots; the first receiver remains strongly reachable and owns its displayed frame.
  const replacement = session(1, 98304);
  await replacement.producer.ready;
  await render(replacement, 3, 128, 255);
  const frame = await replacement.next('frame');
  assert.equal(first.receiver.release(2), false);
  assert.equal(readSharedFrame(frame).length, 32768);
  assert.deepEqual([...readSharedFrame(held).subarray(0, 4)], [255, 255, 255, 255]);
  assert.equal(first.receiver.release(held.deliveryId), true);
  assert.equal(replacement.receiver.release(frame.deliveryId), true);
});
