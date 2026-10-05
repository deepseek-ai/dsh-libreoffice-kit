/** Electron-independent Node-API producer and receiver for native rendering. */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
let binding;
const budgets = new WeakMap();
function loadBinding() {
  return binding ??= require(fileURLToPath(new URL(`./prebuilds/${process.platform}-${process.arch}/render.node`, import.meta.url)));
}
/** Share one allocation budget across all native views in a window. */
export function createBudget(maxBytes) {
  const budget = Object.freeze({});
  budgets.set(budget, loadBinding().createBudget(maxBytes));
  return budget;
}
/** Create a private native receiver. Calls onEvent only on the JavaScript thread. */
export function createReceiver({ maxFrames, maxBytes, budget, displayAdapter, readbackTimeoutMs, presentation = 'shared-texture', parentWindow,
  framePolicy = presentation === 'native-window' ? 'latest' : 'ordered' }, onEvent) {
  loadBinding();
  const allocationBudget = budgets.get(budget);
  if (!allocationBudget) throw new TypeError("Receiver requires a budget from createBudget()");
  if (framePolicy !== 'ordered' && framePolicy !== 'latest') throw new TypeError('Invalid native frame policy');
  if (presentation !== 'shared-texture' && presentation !== 'native-window') throw new TypeError('Invalid native presentation backend');
  if (presentation === 'native-window' && framePolicy !== 'latest') throw new TypeError('Native window presentation requires latest frames');
  const { native, endpoint } = binding.create(maxFrames, maxBytes, onEvent, allocationBudget, displayAdapter === null ? '' : displayAdapter,
    readbackTimeoutMs, framePolicy === 'latest', presentation === 'native-window', parentWindow);
  let closed;
  return {
    endpoint,
    bindProducer(pid) { binding.bind(native, pid); },
    send(json) { binding.send(native, json); },
    release(deliveryId) { return binding.release(native, deliveryId); },
    setGeometry(geometry) { binding.setGeometry(native, geometry); },
    async capture() { return binding.capture(native); },
    close() { return closed ??= binding.close(native); },
  };
}
/** Identify the adapter owning a native texture, or null when unavailable. */
export function getAdapter(handle) {
  return loadBinding().getAdapter(handle) || null;
}

/** Create a producer whose transport and engine callbacks run on one native thread. */
export function createProducer({ endpoint, maxPendingOperations, operationTimeoutMs, engine }, onEvent) {
  const api = loadBinding();
  const { native, ready, closed } = api.createProducer(endpoint, maxPendingOperations, operationTimeoutMs, engine, onEvent);
  const command = (kind, ...args) => api.producerCommand(native, kind, ...args);
  return Object.freeze({
    ready,
    closed,
    async acquire(width, height) {
      const surface = await command(0, width, height);
      const discard = async () => command(4, surface);
      return Object.freeze({
        width, height,
        async writeBgra(pixels, stride) {
          if (!Buffer.isBuffer(pixels) || pixels.buffer instanceof SharedArrayBuffer) {
            throw new TypeError('CPU pixels require a Buffer backed by a non-shared ArrayBuffer');
          }
          await command(1, surface, pixels, stride);
        },
        async render() { await command(2, surface); },
        async submit(frameId, metadata) { await command(3, surface, frameId, metadata); },
        discard,
        close: discard,
      });
    },
    async send(json) { await command(5, json); },
    async start({ width, height, generation, frameIntervalMs }) {
      await command(6, width, height, generation, frameIntervalMs);
    },
    async update(json, inputSequence) { await command(7, json, inputSequence); },
    async stop() { await command(8); },
    close() { api.closeProducer(native); return closed; },
  });
}
