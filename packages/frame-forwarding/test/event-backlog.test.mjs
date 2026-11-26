/**
 * Pending-event limit of the built receiver. One connection may have at most 256 `message` and `frame` events awaiting
 * the JavaScript thread, counted together; the event whose callback is running holds one, and a frame JavaScript keeps
 * after its callback holds none. A connection that exceeds the limit ends with one `disconnected` carrying the reason,
 * after the events it already queued, and one `drained` once its frames are released; the channel keeps listening on
 * the same TX credential. Lifecycle notices take no quota, and refusals coalesce to one pending `rejected` event.
 *
 * Each case stalls the JavaScript thread with `Atomics.wait`, so native threads queue events that nothing dispatches,
 * and ends the stall on a producer's signal file rather than after a fixed time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blockUntil, corruptTx, indexOf, ofConnection, openChannel, pendingLimit, pendingLimitText, range, sequence, signalled,
  signalPrefix, startProducer, summarize, types, within,
} from './backlog-harness.mjs';

const supported = process.platform === 'win32' || process.platform === 'darwin';
const fill = (count, type) => Array(count).fill(type);

/**
 * Send `messages` control messages while JavaScript stays blocked in the first `connected` callback. A successor started
 * there retries while the first connection is current, so its connection, which ends the stall, happens only after the
 * receiver ended and drained the first one. The successor then sends three messages and leaves when asked.
 */
async function stalledFlood(t, messages, after, framePolicy) {
  const successorSignal = signalPrefix();
  let successor, stalled;
  const channel = openChannel(t, (event, receiver) => {
    if (event.type === 'connected') {
      receiver.send(event.connectionId, 'go');
      if (event.connectionId !== 1) return;
      successor = startProducer(t, receiver.tx, 'produce', {
        messages: 3, 'wait-go': 1, after: 'hold', 'hold-ms': 30000, 'retry-busy': 1, signal: successorSignal,
      });
      stalled = blockUntil(() => signalled(successorSignal, 'connected') || signalled(successorSignal, 'connect-failed'), 30000);
    } else if (event.type === 'message' && event.connectionId === 2 && sequence([event])[0] === 2) {
      receiver.send(event.connectionId, 'exit');
    }
  }, { framePolicy });
  const main = startProducer(t, channel.receiver.tx, 'produce', { messages, 'wait-go': 1, after, 'hold-ms': 30000 });
  await channel.waitFor('the successor to drain',
    events => indexOf(events, 'drained', 2) >= 0 || events.some(event => event.type === 'failed'), 60000);
  return { channel, main, successor, stalled };
}

/** The successor of `stalledFlood` connected with the same TX, exchanged its messages and left normally. */
async function expectSuccessor(channel, successor) {
  await within(successor.exited, 15000);
  assert.ok(successor.line('connected'), successor.lines.join('\n'));
  const second = ofConnection(channel.events, 2);
  assert.deepEqual(types(second), ['connected', 'message', 'message', 'message', 'disconnected', 'drained']);
  assert.deepEqual(sequence(second), [0, 1, 2]);
  assert.deepEqual(second.at(-2), { type: 'disconnected', connectionId: 2 });
  assert.ok(indexOf(channel.events, 'drained', 1) < indexOf(channel.events, 'connected', 2));
  // Every busy refusal of the successor happened during the stall, so at most one was pending.
  const rejected = channel.events.filter(event => event.type === 'rejected');
  assert.ok(rejected.length <= 1, summarize(channel.events));
  for (const event of rejected) assert.deepEqual(event, { type: 'rejected', text: 'channel-busy' });
  assert.equal(channel.count('failed'), 0);
}

for (const messages of [200, pendingLimit]) {
  test(`${messages} messages queued behind a blocked JavaScript thread all arrive and the connection ends without a reason`, {
    timeout: 90000, skip: !supported,
  }, async t => {
    const { channel, main, successor, stalled } = await stalledFlood(t, messages, 'goodbye');
    assert.equal(stalled, true, successor.lines.join('\n'));
    const first = ofConnection(channel.events, 1);
    assert.deepEqual(types(first), ['connected', ...fill(messages, 'message'), 'disconnected', 'drained'], summarize(first));
    assert.deepEqual(sequence(first), range(messages));
    assert.deepEqual(first.at(-2), { type: 'disconnected', connectionId: 1 });
    assert.equal(await main.waitLine(['sent'], 10000), `sent ok=${messages} failed=0`);
    await expectSuccessor(channel, successor);
  });
}

for (const [messages, framePolicy] of [[pendingLimit + 1, 'ordered'], [2000, 'ordered'], [2000, 'latest']]) {
  test(`${messages} messages exceed the limit (${framePolicy} frames): the first 256 arrive in order, then one disconnected with the reason, and a successor connects`, {
    timeout: 90000, skip: !supported,
  }, async t => {
    const { channel, main, successor, stalled } = await stalledFlood(t, messages, 'hold', framePolicy);
    assert.equal(stalled, true, successor.lines.join('\n'));
    const first = ofConnection(channel.events, 1);
    assert.deepEqual(types(first), ['connected', ...fill(pendingLimit, 'message'), 'disconnected', 'drained'], summarize(first));
    assert.deepEqual(sequence(first), range(pendingLimit));
    assert.deepEqual(first.at(-2), { type: 'disconnected', connectionId: 1, text: pendingLimitText });
    // The receiver ended the producer's connection; the producer did not leave on its own.
    assert.match(await main.waitLine(['closed', 'hold-timeout'], 10000) ?? '', /^closed\b/);
    assert.throws(() => channel.receiver.send(1, 'exit'), /not active/);
    await expectSuccessor(channel, successor);
  });
}

/**
 * Flood messages behind a frame that JavaScript holds. With `inCallback` JavaScript blocks inside the frame's callback,
 * whose event keeps its slot; otherwise the callback returns and a later macrotask blocks, so the frame JavaScript keeps
 * takes no slot. The stall sends "go" first and ends on the producer's `barrier` signal.
 */
async function heldFrameFlood(t, { inCallback, messages, after, barrier }) {
  const signal = signalPrefix();
  let held, stalled;
  const stall = receiver => {
    receiver.send(held.connectionId, 'go');
    stalled = blockUntil(() => signalled(signal, barrier), 30000);
  };
  const channel = openChannel(t, (event, receiver) => {
    if (event.type !== 'frame') return;
    held = event;
    if (inCallback) stall(receiver); else setImmediate(() => stall(receiver));
  }, { releaseFrames: false });
  const producer = startProducer(t, channel.receiver.tx, 'produce', {
    frames: 1, 'frames-first': 1, 'wait-go': 1, messages, after, 'hold-ms': 30000, signal,
  });
  await channel.waitFor('the disconnect', events => events.some(event => event.type === 'disconnected' || event.type === 'failed'), 45000);
  assert.equal(stalled, true, producer.lines.join('\n'));
  assert.equal(await producer.waitLine(['frames'], 10000), 'frames submitted=1 failure=');
  return { channel, producer, held };
}

/** `drained` follows only the release of the frame JavaScript holds, and nothing else follows `disconnected`. */
async function expectDrainAfterRelease(channel, held) {
  // A negative observation needs some time to fail; the positive assertions below do not depend on it.
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(channel.events.at(-1).type, 'disconnected', summarize(channel.events));
  assert.equal(channel.receiver.release(held.deliveryId), true);
  assert.equal(channel.receiver.release(held.deliveryId), false, 'a delivery is released exactly once');
  await channel.waitFor('the drain', events => events.some(event => event.type === 'drained'), 15000);
  assert.deepEqual(channel.events.at(-1), { type: 'drained', connectionId: 1 });
  assert.equal(channel.count('drained'), 1);
  assert.equal(channel.count('failed'), 0);
}

test('a frame whose callback is running takes one slot: 255 messages fit behind it', { timeout: 90000, skip: !supported }, async t => {
  const { channel, held } = await heldFrameFlood(t, { inCallback: true, messages: pendingLimit - 1, after: 'goodbye', barrier: 'goodbye' });
  assert.deepEqual(types(channel.events), ['connected', 'frame', ...fill(pendingLimit - 1, 'message'), 'disconnected'], summarize(channel.events));
  assert.deepEqual(sequence(channel.events), range(pendingLimit - 1));
  assert.deepEqual(channel.events.at(-1), { type: 'disconnected', connectionId: 1 });
  await expectDrainAfterRelease(channel, held);
});

test('a frame whose callback is running takes one slot: the 256th message behind it exceeds the limit, and drained waits for the frame', {
  timeout: 90000, skip: !supported,
}, async t => {
  const { channel, producer, held } = await heldFrameFlood(t, { inCallback: true, messages: 2000, after: 'hold', barrier: 'closed' });
  assert.deepEqual(types(channel.events), ['connected', 'frame', ...fill(pendingLimit - 1, 'message'), 'disconnected'], summarize(channel.events));
  assert.deepEqual(sequence(channel.events), range(pendingLimit - 1));
  assert.deepEqual(channel.events.at(-1), { type: 'disconnected', connectionId: 1, text: pendingLimitText });
  assert.match(await producer.waitLine(['closed', 'hold-timeout'], 10000) ?? '', /^closed\b/);
  await expectDrainAfterRelease(channel, held);
});

test('a frame JavaScript keeps after its callback takes no slot: 256 messages fit, and drained waits for the frame', {
  timeout: 90000, skip: !supported,
}, async t => {
  const { channel, held } = await heldFrameFlood(t, { inCallback: false, messages: pendingLimit, after: 'goodbye', barrier: 'goodbye' });
  assert.deepEqual(types(channel.events), ['connected', 'frame', ...fill(pendingLimit, 'message'), 'disconnected'], summarize(channel.events));
  assert.deepEqual(sequence(channel.events), range(pendingLimit));
  assert.deepEqual(channel.events.at(-1), { type: 'disconnected', connectionId: 1 });
  await expectDrainAfterRelease(channel, held);
});

test('a frame JavaScript keeps after its callback takes no slot: the 257th message exceeds the limit, and drained waits for the frame', {
  timeout: 90000, skip: !supported,
}, async t => {
  const { channel, producer, held } = await heldFrameFlood(t, { inCallback: false, messages: pendingLimit + 1, after: 'hold', barrier: 'closed' });
  assert.deepEqual(types(channel.events), ['connected', 'frame', ...fill(pendingLimit, 'message'), 'disconnected'], summarize(channel.events));
  assert.deepEqual(sequence(channel.events), range(pendingLimit));
  assert.deepEqual(channel.events.at(-1), { type: 'disconnected', connectionId: 1, text: pendingLimitText });
  assert.match(await producer.waitLine(['closed', 'hold-timeout'], 10000) ?? '', /^closed\b/);
  await expectDrainAfterRelease(channel, held);
});

test('credential refusals coalesce once per blocked window and can be reported again after dispatch', {
  timeout: 240000, skip: !supported,
}, async t => {
  const channel = openChannel(t);
  const bad = corruptTx(channel.receiver.tx);
  const expected = [];
  for (const connectionId of [1, 2]) {
    const refuserSignals = [signalPrefix(), signalPrefix()];
    const refusers = refuserSignals.map(signal => startProducer(t, bad, 'refuse', { count: 40, 'max-ms': 30000, signal }));
    // No JS callback can run until both refusers finish and the listener admits the valid producer behind them.
    const refused = blockUntil(() => refuserSignals.every(signal => signalled(signal, 'refused') || signalled(signal, 'device-failed')), 60000);
    const signal = signalPrefix();
    const producer = startProducer(t, channel.receiver.tx, 'produce', { after: 'goodbye', signal });
    const admitted = blockUntil(() => signalled(signal, 'connected') || signalled(signal, 'connect-failed'), 30000);
    assert.deepEqual({ refused, admitted }, { refused: true, admitted: true });
    await Promise.all(refusers.map(refuser => within(refuser.exited, 15000)));
    for (const refuser of refusers) assert.match(refuser.line('refused') ?? '', /^refused credential=40 other=0 accepted=0\b/);
    // The drain is a dispatch barrier: this window's rejection was delivered before the next window starts.
    await channel.waitFor('the producer to drain', events => indexOf(events, 'drained', connectionId) >= 0, 30000);
    expected.push(
      { type: 'rejected', text: 'invalid-credential' },
      { type: 'connected', connectionId, pid: producer.child.pid },
      { type: 'disconnected', connectionId },
      { type: 'drained', connectionId },
    );
    assert.deepEqual(channel.events, expected);
  }
});

test('N refusals while JavaScript keeps dispatching arrive as between one and N rejected events', { timeout: 90000, skip: !supported }, async t => {
  const channel = openChannel(t);
  const refuser = startProducer(t, corruptTx(channel.receiver.tx), 'refuse', { count: 20, 'max-ms': 30000 });
  await within(refuser.exited, 45000);
  assert.match(refuser.line('refused') ?? '', /^refused credential=20 other=0 accepted=0\b/);
  startProducer(t, channel.receiver.tx, 'produce', { after: 'goodbye' });
  await channel.waitFor('the producer to drain', events => events.some(event => event.type === 'drained'), 30000);
  // Every refusal was queued before the producer connected, so its rejected events all come first.
  const rejected = channel.events.filter(event => event.type === 'rejected');
  assert.ok(rejected.length >= 1 && rejected.length <= 20, `${rejected.length} rejected events`);
  assert.deepEqual(new Set(rejected.map(event => event.text)), new Set(['invalid-credential']));
  assert.deepEqual(types(channel.events.slice(rejected.length)), ['connected', 'disconnected', 'drained']);
});

for (const { messages, barrier } of [{ messages: 2000, barrier: 'closed' }, { messages: 200, barrier: 'sent' }]) {
  test(`close() settles promptly while JavaScript has not dispatched the events of ${messages} messages`, {
    timeout: 90000, skip: !supported,
  }, async t => {
    const signal = signalPrefix();
    let stalled, closing;
    const channel = openChannel(t, (event, receiver) => {
      if (event.type !== 'connected') return;
      receiver.send(event.connectionId, 'go');
      // With 2000 messages the receiver has already ended the connection; with 200 it is still current.
      stalled = blockUntil(() => signalled(signal, barrier), 30000);
      closing = receiver.close();
    });
    const producer = startProducer(t, channel.receiver.tx, 'produce', { messages, 'wait-go': 1, after: 'hold', 'hold-ms': 30000, signal });
    await channel.waitFor('the connection', events => events.some(event => event.type === 'connected'), 30000);
    assert.equal(stalled, true, producer.lines.join('\n'));
    const started = performance.now();
    assert.equal(await within(closing.then(() => 'closed'), 10000), 'closed', `close() pending after ${Math.round(performance.now() - started)} ms`);
    assert.match(await producer.waitLine(['closed', 'hold-timeout'], 10000) ?? '', /^closed\b/);
    // Events queued before close() are still dispatched, possibly after it settles.
    await channel.waitFor('the connection to end', events => events.some(event => event.type === 'disconnected'), 10000);
    const first = ofConnection(channel.events, 1);
    assert.deepEqual(sequence(first), range(sequence(first).length));
    if (messages === 2000) {
      assert.deepEqual(sequence(first), range(pendingLimit));
      assert.deepEqual(first.find(event => event.type === 'disconnected'), { type: 'disconnected', connectionId: 1, text: pendingLimitText });
    }
    assert.equal(channel.count('failed'), 0);
    assert.equal(channel.count('disconnected'), 1);
    // Only drained may follow disconnected.
    assert.deepEqual(types(first).slice(types(first).indexOf('disconnected') + 1).filter(type => type !== 'drained'), [], summarize(first));
  });
}

test('valid producers connect, or are refused as busy, while other processes keep presenting a wrong credential', {
  timeout: 240000, skip: process.platform !== 'win32',
}, async t => {
  const channel = openChannel(t);
  const bad = corruptTx(channel.receiver.tx);
  const refusers = [0, 1].map(() => startProducer(t, bad, 'refuse', { count: 0, 'max-ms': 180000 }));
  for (const refuser of refusers) assert.equal(await refuser.waitLine(['refusing', 'refused', 'device-failed'], 30000), 'refusing');
  const outcomes = [];
  for (let round = 0; round < 20; round++) {
    const probe = startProducer(t, channel.receiver.tx, 'produce', { after: 'goodbye' });
    assert.notEqual(await within(probe.exited, 30000), 'timeout', `probe ${round} hung: ${probe.lines.join(' | ')}`);
    outcomes.push(probe.lines[0] ?? `no output: ${probe.stderr()}`);
  }
  // Both refusers were still presenting the wrong credential when the last probe finished.
  assert.deepEqual(refusers.map(refuser => refuser.child.exitCode), [null, null]);
  assert.deepEqual(outcomes.filter(outcome => !/^connected\b/.test(outcome) && !outcome.startsWith('connect-failed channel-busy')), []);
  assert.ok(outcomes.some(outcome => /^connected\b/.test(outcome)), outcomes.join('\n'));
  assert.equal(channel.count('failed'), 0);
});
