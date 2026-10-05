/** Worker teardown fixture; the receiver deliberately leaves the handshake unbound. */
import { parentPort, workerData } from 'node:worker_threads';
import { createProducer } from './sdk-fixture.mjs';

const producer = createProducer({ endpoint: workerData.endpoint, maxPendingOperations: 4, operationTimeoutMs: 10000 }, () => {});
void producer.ready.catch(() => {});
parentPort.postMessage('created');
if (workerData.holdSurface) {
  await producer.ready;
  const surface = await producer.acquire(64, 64);
  await surface.writeBgra(Buffer.alloc(16384, 255), 256);
  await producer.send('surface-held');
}
