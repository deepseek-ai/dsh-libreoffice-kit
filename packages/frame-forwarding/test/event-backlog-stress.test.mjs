/**
 * Seeded stress of the receiver's pending-event limit. Each case varies message count and length, JavaScript stalls,
 * wrong-credential connections, how the producer leaves, when a successor arrives, when the channel closes and whether
 * frames are submitted, then checks the channel invariants:
 *
 * - no case hangs and `close()` settles within 10 s; no channel reports `failed`;
 * - each connection gets exactly one `disconnected` and one `drained`, in that order and after its producer events, so
 *   neither a connection nor the channel ends silently; a channel closed early still disconnects every connection and
 *   drains each connection that held no frames;
 * - messages of one connection arrive once each and in order, all of them when the connection ended without a reason;
 *   only the flooding producer's connection carries the limit reason;
 * - while the channel is open, valid producers connect or are refused as `channel-busy`, never as unavailable, and a
 *   later producer connects with the same TX;
 * - `rejected` events number at least one when credentials were refused, and at most the refusals made;
 * - the shared byte budget returns in full, so a fresh receiver on it still receives a frame.
 *
 * Skipped unless `KIT_FRAME_FORWARDING_STRESS=1`. Further variables:
 * - `KIT_FRAME_FORWARDING_STRESS_CASES`: number of cases, default 40;
 * - `KIT_FRAME_FORWARDING_STRESS_SEED`: base seed, default random; case i uses `(seed + i * 7919) >>> 0`;
 * - `KIT_FRAME_FORWARDING_STRESS_SEEDS`: comma-separated case seeds to replay instead;
 * - `KIT_FRAME_FORWARDING_STRESS_MINUTES`: start no case after this many minutes, default 15.
 * Each case prints its seed and parameters and is named after its seed. Replay a failure with
 * `KIT_FRAME_FORWARDING_STRESS=1 KIT_FRAME_FORWARDING_STRESS_SEEDS=<seed> node --test test/event-backlog-stress.test.mjs`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

function integer(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  return value;
}
const enabled = process.env.KIT_FRAME_FORWARDING_STRESS === '1' && (process.platform === 'win32' || process.platform === 'darwin');
const baseSeed = enabled ? integer('KIT_FRAME_FORWARDING_STRESS_SEED', Math.floor(Math.random() * 2 ** 31)) : 0;
const replay = process.env.KIT_FRAME_FORWARDING_STRESS_SEEDS?.split(',').map(seed => seed.trim()).filter(Boolean).map(seed => {
  const value = Number(seed);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`KIT_FRAME_FORWARDING_STRESS_SEEDS has an invalid seed ${JSON.stringify(seed)}`);
  return value >>> 0;
});
const seeds = enabled
  ? replay ?? Array.from({ length: integer('KIT_FRAME_FORWARDING_STRESS_CASES', 40) }, (_, index) => (baseSeed + index * 7919) >>> 0)
  : [];
const budgetMs = integer('KIT_FRAME_FORWARDING_STRESS_MINUTES', 15) * 60000;

if (!enabled) {
  test('seeded stress of the receiver pending-event limit', { skip: 'set KIT_FRAME_FORWARDING_STRESS=1 on Windows or macOS' }, () => {});
} else {
  // The harness builds its producer and loads the SDK, so a disabled run does neither.
  const {
    blockFor, corruptTx, createBudget, ofConnection, openChannel, pendingLimitText, sequence, startProducer, summarize, within,
  } = await import('./backlog-harness.mjs');

  function mulberry32(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let value = Math.imul(state ^ (state >>> 15), 1 | state);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }
  function params(seed) {
    const random = mulberry32(seed);
    const pick = values => values[Math.floor(random() * values.length)];
    const messages = pick([0, 10, 200, 255, 256, 257, 400, 1000, 3000, 20000]);
    let length = pick([16, 64, 1024, 8000, 16000]);
    // Keep one case's traffic below 40 MB.
    while (messages * length > 40e6) length = Math.floor(length / 2);
    const blockOnConnected = pick([0, 0, 0, 50, 300, 1500]);
    const blockAtMessage = pick([false, false, true]) ? { seq: pick([0, 100, 255]), ms: pick([100, 500, 1500]) } : null;
    const timedBlocks = Array.from({ length: pick([0, 0, 1, 2, 3]) }, () => ({ at: Math.floor(random() * 1500), ms: pick([20, 100, 500, 1500]) }));
    const refusals = pick([0, 0, 0, 50, 300]);
    return {
      messages, length, blockOnConnected, blockAtMessage, timedBlocks, refusals, refusers: refusals ? pick([1, 2]) : 0,
      end: pick(['hold', 'goodbye', 'crash', 'kill']), holdMs: 500 + Math.floor(random() * 2500), killAt: Math.floor(random() * 1500),
      successorAt: pick([-1, 0, 300, 1000, 2500]), closeAt: pick(['after', 'after', 'after', 'connected', 'during']),
      closeDelay: Math.floor(random() * 500), frames: pick([0, 0, 2, 5]), framePolicy: pick(['ordered', 'ordered', 'latest']),
    };
  }

  const connectionIds = events => events.flatMap(event => (event.type === 'connected' ? [event.connectionId] : []));
  const has = (events, type, id) => ofConnection(events, id).some(event => event.type === type);
  const unavailable = producer => producer?.lines.some(line => line.includes('receiver unavailable')) ?? false;
  /** A valid producer connected, or was refused because another producer held the channel. */
  const admittedOrBusy = producer => producer.line('connected') !== undefined || producer.line('connect-failed')?.startsWith('connect-failed channel-busy') === true;

  /** Whether a fresh receiver on `budget` receives one frame of a new producer. */
  async function framesFlow(budget, maxBytes) {
    const channel = openChannel(null, undefined, { maxFrames: 1, maxBytes, budget });
    // A producer that leaves at once loses a frame the receiver has not delivered, so this one holds until asked to exit.
    const producer = startProducer(null, channel.receiver.tx, 'produce', { frames: 1, after: 'hold', 'hold-ms': 8000 });
    try {
      await channel.waitFor('the frame check frame', events => events.some(event => event.type === 'frame'), 6000);
      const connected = channel.events.find(event => event.type === 'connected');
      if (connected) channel.receiver.send(connected.connectionId, 'exit');
      await within(producer.exited, 15000);
      await channel.waitFor('the frame check to drain', events => events.some(event => event.type === 'drained'), 10000);
      return { ok: channel.count('frame') === 1, detail: `${producer.lines.join(' | ')}; ${summarize(channel.events)}` };
    } catch (error) {
      return { ok: false, detail: `${error.message}; ${producer.lines.join(' | ')}` };
    } finally {
      await within(channel.receiver.close(), 10000);
      await producer.kill();
    }
  }

  /** The smallest budget with which a receiver of maxFrames 1 still receives a 64x64 frame, so a leak blocks the check. */
  let tightBudget = 0;
  for (const bytes of [16384, 32768, 65536, 131072, 262144, 524288, 1048576]) {
    if ((await framesFlow(createBudget(bytes), bytes)).ok) { tightBudget = bytes; break; }
  }
  assert.ok(tightBudget > 0, 'no budget up to 1 MiB delivered a frame');
  console.log(`[frame-forwarding stress] base seed ${baseSeed}, ${seeds.length} cases, tight budget ${tightBudget} bytes`);
  const started = performance.now();
  let hung;

  async function runCase(t, p) {
    const violations = [];
    const add = (kind, detail) => { violations.push({ kind, detail }); };
    const maxBytes = p.frames > 0 ? tightBudget : 1 << 20;
    const budget = createBudget(maxBytes);
    let closing, stalledOnConnect = false;
    const channel = openChannel(t, (event, receiver) => {
      if (event.type === 'connected') {
        // The successor can connect first; it ignores "go".
        try { receiver.send(event.connectionId, 'go'); } catch { /* A connection that already ended refuses the send. */ }
        if (stalledOnConnect) return;
        stalledOnConnect = true;
        blockFor(p.blockOnConnected);
        if (p.closeAt === 'connected') closing ??= receiver.close();
      } else if (event.type === 'message' && p.blockAtMessage && sequence([event])[0] === p.blockAtMessage.seq) {
        blockFor(p.blockAtMessage.ms);
      }
    }, { maxFrames: 1, maxBytes, budget, framePolicy: p.framePolicy });
    const { receiver, events } = channel;
    const timers = [];
    const later = (ms, action) => { timers.push(setTimeout(action, ms)); };
    const refusers = Array.from({ length: p.refusers }, () => startProducer(t, corruptTx(receiver.tx), 'refuse', {
      count: Math.ceil(p.refusals / p.refusers), 'max-ms': 8000,
    }));
    const main = startProducer(t, receiver.tx, 'produce', {
      messages: p.messages, length: p.length, 'wait-go': 1, after: p.end === 'kill' ? 'hold' : p.end, 'hold-ms': p.holdMs, frames: p.frames,
    });
    for (const timed of p.timedBlocks) later(timed.at, () => blockFor(timed.ms));
    if (p.end === 'kill') later(p.killAt, () => main.child.kill('SIGKILL'));
    if (p.closeAt === 'during') later(300 + p.closeDelay, () => { closing ??= receiver.close(); });
    let successor;
    const successorStarted = new Promise(resolve => {
      if (p.successorAt < 0) { resolve(); return; }
      later(p.successorAt, () => {
        successor = startProducer(t, receiver.tx, 'produce', { after: 'hold', 'hold-ms': 300, frames: p.frames > 0 ? 1 : 0 });
        resolve();
      });
    });
    if (await within(main.exited, 30000) === 'timeout') add('producer-hang', main.lines);
    for (const refuser of refusers) if (await within(refuser.exited, 20000) === 'timeout') add('refuser-hang', refuser.lines);
    await successorStarted;
    if (successor && await within(successor.exited, 20000) === 'timeout') add('successor-hang', successor.lines);
    for (const timer of timers) clearTimeout(timer);

    const closedEarly = closing !== undefined;
    const legit = [main, successor].filter(Boolean);
    let probe;
    if (!closedEarly) {
      const reported = legit.filter(producer => producer.line('connected') !== undefined).length;
      // Every connection a producer reported is known to JavaScript and drained before the probe connects.
      const settled = list => connectionIds(list).length >= reported && connectionIds(list).every(id => has(list, 'drained', id));
      await channel.waitFor('every connection to drain', settled, 20000).catch(error => add('missing-drained', error.message));
      const before = connectionIds(events).length;
      probe = startProducer(t, receiver.tx, 'produce', { after: 'goodbye' });
      if (await within(probe.exited, 20000) === 'timeout') add('probe-hang', probe.lines);
      if (probe.line('connected') === undefined) add('probe-refused', probe.lines);
      else {
        await channel.waitFor('the probe to drain', list => connectionIds(list).length > before && settled(list), 20000)
          .catch(error => add('probe-not-drained', error.message));
      }
    }
    closing ??= receiver.close();
    const closeStarted = performance.now();
    if (await within(closing, 10000) === 'timeout') add('close-timeout', Math.round(performance.now() - closeStarted));
    else if (closedEarly) {
      // Events queued before the close are still dispatched, possibly after close settles.
      const ended = list => connectionIds(list).every(id => has(list, 'disconnected', id) && (p.frames > 0 || has(list, 'drained', id)));
      await channel.waitFor('every connection to end after close', ended, 10000).catch(error => add('missing-terminal-after-close', error.message));
    }

    // Per-connection order, uniqueness and message sequence.
    const pidOf = new Map(events.flatMap(event => (event.type === 'connected' ? [[event.connectionId, event.pid]] : [])));
    for (const id of connectionIds(events)) {
      const own = ofConnection(events, id);
      const kinds = own.map(event => event.type);
      if (kinds[0] !== 'connected' || kinds.lastIndexOf('connected') !== 0) add('connected-order', { id, types: summarize(own) });
      const disconnected = kinds.filter(type => type === 'disconnected').length, drained = kinds.filter(type => type === 'drained').length;
      if (disconnected > 1 || drained > 1) add('duplicate-terminal', { id, disconnected, drained });
      if (!closedEarly && (disconnected !== 1 || drained !== 1)) add('missing-terminal', { id, disconnected, drained });
      if (drained === 1 && kinds.at(-1) !== 'drained') add('event-after-drained', { id, types: summarize(own) });
      const ending = kinds.indexOf('disconnected');
      if (drained === 1 && (ending < 0 || kinds.indexOf('drained') < ending)) add('drained-before-disconnected', { id });
      if (ending >= 0 && kinds.slice(ending).some(type => type === 'message' || type === 'frame')) add('producer-event-after-disconnected', { id, types: summarize(own) });
      const seqs = sequence(own);
      const bad = seqs.findIndex((seq, index) => seq !== index);
      if (bad >= 0) add('message-order', { id, index: bad, seq: seqs[bad] });
      const text = own.find(event => event.type === 'disconnected')?.text;
      if (text === pendingLimitText && pidOf.get(id) !== main.child.pid) add('overflow-without-flood', { id });
    }
    if (channel.count('failed') > 0) add('failed', events.filter(event => event.type === 'failed'));

    if (!closedEarly) {
      const mainId = [...pidOf].find(([, pid]) => pid === main.child.pid)?.[0];
      const mainEvents = mainId === undefined ? [] : ofConnection(events, mainId);
      const mainText = mainEvents.find(event => event.type === 'disconnected')?.text;
      for (const producer of [...legit, probe]) if (unavailable(producer)) add('receiver-unavailable', producer.lines);
      const killedEarly = p.end === 'kill' && main.lines.length === 0;
      if (!killedEarly && !admittedOrBusy(main)) add('main-refused', main.lines);
      if (successor && !admittedOrBusy(successor)) add('successor-refused', successor.lines);
      if (main.line('connected') !== undefined && mainId === undefined) add('missing-connected', main.lines);
      // The receiver ends a connection only with a reason; a clean end delivers every message sent.
      if (main.line('closed') !== undefined && mainText === undefined) add('closed-without-reason', main.line('closed'));
      const sent = /^sent ok=(\d+)/.exec(main.line('sent') ?? '');
      if (mainId !== undefined && mainText === undefined && (p.end === 'hold' || p.end === 'goodbye') && sent && sequence(mainEvents).length !== Number(sent[1]))
        add('lost-messages', { sent: Number(sent[1]), received: sequence(mainEvents).length });
      const frames = /^frames submitted=(\d+) failure=(.*)$/.exec(main.line('frames') ?? '');
      const plannedStall = p.blockOnConnected + (p.blockAtMessage?.ms ?? 0) + p.timedBlocks.reduce((total, block) => total + block.ms, 0);
      if (frames && mainText === undefined && (frames[2] !== '' || (Number(frames[1]) < p.frames && plannedStall <= 2000)))
        add('frames-stalled', main.line('frames'));
      // Each refusal queues at most one rejected event, and a pending one is always delivered.
      const counts = refusers.map(refuser => /credential=(\d+) other=(\d+)/.exec(refuser.line('refused') ?? ''));
      const credential = counts.reduce((total, match) => total + Number(match?.[1] ?? 0), 0);
      const refusals = credential + counts.reduce((total, match) => total + Number(match?.[2] ?? 0), 0)
        + [...legit, probe].filter(producer => producer?.line('connect-failed') !== undefined).length;
      const rejected = channel.count('rejected');
      if (rejected > refusals || (credential > 0 && rejected === 0)) add('rejected-count', { rejected, refusals, credential });
    }
    if (p.frames > 0 && violations.every(violation => violation.kind !== 'close-timeout')) {
      const check = await framesFlow(budget, maxBytes);
      if (!check.ok) add('budget-not-returned', check.detail);
    }
    return { violations, events };
  }

  for (const seed of seeds) {
    test(`keeps channel invariants for seed ${seed}`, { timeout: 150000 }, async t => {
      if (hung !== undefined) { t.skip(`seed ${hung} hung, and its producers or receiver may still be running`); return; }
      if (performance.now() - started > budgetMs) { t.skip('the stress time budget is spent'); return; }
      const p = params(seed);
      console.log(`[frame-forwarding stress] seed ${seed} ${JSON.stringify(p)}`);
      const replayHint = `replay with KIT_FRAME_FORWARDING_STRESS=1 KIT_FRAME_FORWARDING_STRESS_SEEDS=${seed}`;
      const outcome = await within(runCase(t, p), 120000);
      if (outcome === 'timeout') { hung = seed; assert.fail(`seed ${seed} did not finish within 120 s; ${replayHint}`); }
      assert.deepEqual(outcome.violations, [], `seed ${seed} ${JSON.stringify(p)}; events: ${summarize(outcome.events)}; ${replayHint}`);
    });
  }
}
