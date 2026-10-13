/** No-producer receiver cleanup, isolated so leaked native owners cannot hold the test runner. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const { createBudget, createReceiver } = await import(process.env.RECEIVER_TEST_SDK_URL ?? './sdk-fixture.mjs');
const create = (displayAdapter = process.platform === 'win32' ? '0:1' : null, callback = () => {}) => createReceiver({
  maxFrames: 3,
  maxBytes: 256 * 1024 ** 2,
  budget: createBudget(256 * 1024 ** 2),
  displayAdapter,
  readbackTimeoutMs: 1000,
}, callback);

if (!isMainThread) {
  const receivers = Array.from({ length: 8 }, () => create());
  globalThis.cleanupReceivers = receivers;
  if (workerData === 'close-then-terminate') await Promise.all(receivers.map(receiver => receiver.close()));
  if (workerData === 'close-and-terminate') for (const receiver of receivers) receiver.close();
  parentPort.postMessage('ready');
} else if (process.argv[2] === 'forget-close') {
  let collected = 0;
  const registry = new FinalizationRegistry(() => {
    if (++collected === 8) console.log('collected all receivers');
  });
  // Keep the observer alive independently of the receiver wrappers it observes.
  globalThis.cleanupRegistry = registry;
  for (let index = 0; index < 8; index++) registry.register(create(), index);
  const collect = () => {
    global.gc();
    if (collected !== 8) setImmediate(collect);
  };
  setImmediate(collect);
} else if (process.argv[2] === 'close-known-adapter') {
  const events = [];
  const receiver = create(process.platform === 'win32' ? '0:1' : null, event => events.push(event.type));
  try {
    assert.equal(receiver.release(1), false);
    const closed = receiver.close();
    assert.equal(receiver.close(), closed);
    await closed;
    assert.equal(receiver.release(1), false);
    assert.ok(!events.includes('frame'));
  } finally {
    await receiver.close();
  }
  console.log('receiver closed');
} else {
  assert.ok(['terminate', 'close-then-terminate', 'close-and-terminate'].includes(process.argv[2]));
  const worker = new Worker(new URL(import.meta.url), { workerData: process.argv[2] });
  try {
    const [message] = await once(worker, 'message');
    assert.equal(message, 'ready');
  } finally {
    await worker.terminate();
  }
  console.log('worker terminated');
}
