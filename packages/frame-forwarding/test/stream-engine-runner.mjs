/** Disposable process keeps instrumented native callbacks alive through teardown. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { displayAdapter } from './gpu-fixture.mjs';

const temporary = process.argv[2];
const { createBudget, createProducer, createReceiver } = await import(pathToFileURL(join(temporary, 'index.mjs')).href);
const binding = createRequire(import.meta.url)(join(temporary, 'prebuilds', `${process.platform}-${process.arch}`, 'frame-forwarding.node'));
const options = { timeout: 20000 };

async function until(t, condition) {
  while (!condition()) await delay(5, undefined, { signal: t.signal });
}

function session(t, version = 2, timeout = 10000) {
  const engine = binding.engine(version), frames = [], errors = [], held = new Set();
  const receiver = createReceiver({ maxFrames: 1, maxBytes: 1048576, budget: createBudget(1048576),
    displayAdapter, readbackTimeoutMs: 10000 }, event => {
    if (event.type === 'frame') { frames.push(event); held.add(event.deliveryId); }
    else if (event.type === 'error') errors.push(event.text);
  });
  let producer;
  t.after(async () => {
    try {
      if (producer) await producer.close();
    } finally {
      for (const id of held) receiver.release(id);
      await receiver.close();
    }
  });
  producer = createProducer({ endpoint: receiver.endpoint, maxPendingOperations: 16,
    operationTimeoutMs: timeout, engine }, event => {
    if (event.type === 'error') errors.push(event.text);
  });
  void producer.ready.catch(() => {});
  receiver.bindProducer(process.pid);
  return { producer, receiver, frames, errors, stats: () => binding.stats(engine),
    release(frame) { assert.equal(receiver.release(frame.deliveryId), true); held.delete(frame.deliveryId); },
    async next(index) {
      await until(t, () => frames.length > index || errors.length > 0);
      assert.deepEqual(errors, []);
      return frames[index];
    },
    async start(overrides = {}) {
      await producer.ready;
      await producer.start({ width: 64, height: 64, generation: 1, frameIntervalMs: 1000 / 60, ...overrides });
    },
  };
}

test('a static engine makes zero acquire and submit calls for ten seconds', options, async t => {
  const s = session(t);
  await s.start();
  s.release(await s.next(0));
  await until(t, () => s.stats().prepare >= 2);
  const before = s.stats();
  await delay(10000, undefined, { signal: t.signal });
  const after = s.stats();
  assert.equal(after.acquire - before.acquire, 0);
  assert.equal(after.submit - before.submit, 0);
  assert.equal(after.render - before.render, 0);
  assert.ok(after.prepare > before.prepare, 'The stream remained active while checking application changes');
  assert.equal(s.frames.length, 1);
  await s.producer.update('"dirty"', 1);
  const resumed = await s.next(1);
  assert.equal(JSON.parse(resumed.metadata).inputSequence, 1);
  assert.equal(s.stats().render, 2);
});

test('input resumes an idle stream immediately instead of waiting its long cadence', { timeout: 5000 }, async t => {
  const s = session(t);
  await s.start({ frameIntervalMs: 60000 });
  s.release(await s.next(0));
  await s.producer.update('"dirty"', 1);
  assert.equal(JSON.parse((await s.next(1)).metadata).inputSequence, 1);
});

test('a pending change survives held credit and renders the latest applied input', options, async t => {
  const s = session(t);
  await s.start();
  const first = await s.next(0), before = s.stats();
  await s.producer.update('"dirty"', 1);
  await until(t, () => s.stats().acquire > before.acquire);
  const pending = s.stats();
  await s.producer.update('"clean"', 2);
  await until(t, () => s.stats().prepare > pending.prepare);
  assert.equal(s.stats().acquire, pending.acquire, 'No acquire retries occur without a credit event');
  assert.equal(s.stats().render, 1);
  s.release(first);
  const next = await s.next(1);
  assert.equal(JSON.parse(next.metadata).inputSequence, 2);
  assert.equal(s.stats().input, 2);
});

test('start and resize force an output even when prepare reports no change', options, async t => {
  const s = session(t);
  await s.start();
  s.release(await s.next(0));
  await s.start({ width: 128, generation: 2 });
  const resized = await s.next(1);
  assert.equal(resized.width, 128);
  assert.equal(JSON.parse(resized.metadata).generation, 2);
  assert.equal(s.stats().render, 2);
});

test('animation preparation keeps advancing while credit is held', options, async t => {
  const s = session(t);
  await s.start();
  const first = await s.next(0);
  await s.producer.update('"animation"', 1);
  const before = s.stats();
  await until(t, () => s.stats().prepare >= before.prepare + 3);
  const prepared = s.stats().prepare;
  assert.equal(s.stats().render, 1);
  assert.equal(s.stats().submit, 1);
  s.release(first);
  await s.next(1);
  assert.ok(s.stats().renderedPrepare >= prepared);
});

test('v1 engines keep producing frames without a prepare callback', options, async t => {
  const s = session(t, 1);
  await s.start();
  for (let index = 0; index < 3; ++index) s.release(await s.next(index));
  await s.producer.stop();
  assert.equal(s.stats().prepare, 0);
  assert.ok(s.stats().render >= 3);
});

test('manual surfaces invoke render without prepare', options, async t => {
  const s = session(t);
  await s.producer.ready;
  const surface = await s.producer.acquire(64, 64);
  await surface.render();
  assert.equal(s.stats().prepare, 0);
  assert.equal(s.stats().render, 1);
  await surface.discard();
});

for (const [mode, expected] of [['error', /Fixture preparation failed/], ['invalid', /frame preparation failed/]]) {
  test(`preparation ${mode} closes the producer before acquiring a texture`, options, async t => {
    const s = session(t);
    await s.producer.ready;
    await s.producer.update(JSON.stringify(mode), 0);
    await s.start();
    await s.producer.closed;
    assert.ok(s.errors.some(error => expected.test(error)), s.errors.join('\n'));
    assert.equal(s.stats().acquire, 0);
    assert.equal(s.stats().submit, 0);
    assert.equal(s.stats().destroy, 1);
  });
}

for (const closing of [false, true]) {
  test(`preparation observes ${closing ? 'explicit close' : 'the operation deadline'} before acquisition`, options, async t => {
    const s = session(t, 2, closing ? 10000 : 1000);
    await s.producer.ready;
    await s.producer.update('"block"', 0);
    await s.start();
    await until(t, () => s.stats().prepare > 0);
    if (closing) await s.producer.close();
    await s.producer.closed;
    assert.equal(s.stats().cancelled, 1);
    assert.equal(s.stats().acquire, 0);
    assert.equal(s.stats().submit, 0);
    assert.equal(s.stats().destroy, 1);
    assert.ok(s.errors.some(error => /preparation cancelled or timed out/.test(error)));
  });
}

test('unsupported descriptors and v2 without prepare fail before creating a producer', () => {
  for (const version of [3, 4]) {
    assert.throws(() => createProducer({ endpoint: 'fixture', maxPendingOperations: 16,
      operationTimeoutMs: 1000, engine: binding.engine(version) }, () => {}),
    version === 3 ? /v2 requires prepare/ : /Unsupported native rendering engine ABI/);
  }
});
