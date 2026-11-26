/**
 * Shared setup of the pending-event suites: builds `backlog-producer.cc` against the SDK library, records receiver
 * events and producer output, and blocks the JavaScript thread so the receiver's native threads queue events behind
 * it. A blocked thread cannot read child output, so producers also report each observation as a signal file that a
 * blocked wait tests synchronously.
 */
import assert from 'node:assert/strict';
import { after } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageRoot, createBudget, createReceiver } from './sdk-fixture.mjs';
import { displayAdapter } from './gpu-fixture.mjs';

export { createBudget, createReceiver, displayAdapter };
/** The `disconnected` text of a connection the receiver ended for exceeding its pending-event limit. */
export const pendingLimitText = 'Frame-forwarding producer exceeded the pending event limit (256)';
/** Messages and frames for JavaScript that one connection may have pending. */
export const pendingLimit = 256;

const root = fileURLToPath(new URL('../', import.meta.url));
export const scratch = await mkdtemp(join(tmpdir(), 'kit-frame-forwarding-backlog-'));
after(async () => {
  if (dirname(resolve(scratch)) !== resolve(tmpdir())) throw new Error('Invalid backlog fixture directory');
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const suffix = process.platform === 'win32' ? '.exe' : '';
const producerPath = join(scratch, `backlog-producer${suffix}`);
if (process.platform === 'win32' || process.platform === 'darwin') {
  const include = join(packageRoot, 'include'), output = join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`);
  const source = join(root, 'test/backlog-producer.cc');
  const args = process.platform === 'darwin'
    ? ['-arch', process.arch === 'x64' ? 'x86_64' : 'arm64', '-std=c++17', '-I' + include, source, join(output, 'libdsh_frame_forwarding_sdk.a'),
      '-framework', 'IOSurface', '-framework', 'CoreFoundation', '-lbsm', '-o', producerPath]
    : ['/nologo', '/std:c++17', '/EHsc', '/MD', '/I' + include, source, join(output, 'dsh_frame_forwarding_sdk.lib'), '/Fo' + scratch + '/',
      '/Fe:' + producerPath, '/link', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib'];
  const build = spawnSync(process.platform === 'darwin' ? 'clang++' : 'cl', args, { cwd: scratch, encoding: 'utf8', timeout: 120000, windowsHide: true });
  assert.equal(build.error, undefined, String(build.error));
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
}

let signals = 0;
/** A fresh signal-file prefix for one producer. */
export function signalPrefix() { return join(scratch, `signal-${++signals}`); }
/** Whether the producer started with `signal=<prefix>` has reported `word`. */
export function signalled(prefix, word) { return existsSync(`${prefix}.${word}`); }

/**
 * Block the JavaScript thread, so nothing is dispatched, until `condition` holds or `ms` elapses.
 * @returns Whether the condition held; callers assert it outside the receiver callback.
 */
export function blockUntil(condition, ms) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + ms;
  while (!condition()) {
    if (performance.now() >= deadline) return false;
    Atomics.wait(cell, 0, 0, 5);
  }
  return true;
}
/** Block the JavaScript thread for `ms`; only the stress suite stalls without a condition. */
export function blockFor(ms) { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** Settle with the promise, or with 'timeout' after `ms`. */
export async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), ms); })]);
  } finally { clearTimeout(timer); }
}

/** A credential naming the same endpoint with a wrong secret. */
export function corruptTx(tx) {
  const parts = tx.split('|');
  parts[2] = parts[2].replace(/[0-9a-f]/g, char => (char === '0' ? '1' : '0'));
  return parts.join('|');
}
/** Events of one connection, in arrival order. */
export const ofConnection = (events, id) => events.filter(event => event.connectionId === id);
/** The `seq` of each flooded message, or -1 for another message. */
export const sequence = events => events.flatMap(event => event.type === 'message' ? [Number(/^\{"seq":(\d+),/.exec(event.text)?.[1] ?? -1)] : []);
export const types = events => events.map(event => event.type);
export const range = length => Array.from({ length }, (_, index) => index);
export const indexOf = (events, type, id) => events.findIndex(event => event.type === type && event.connectionId === id);

/** Event types with consecutive repeats folded, such as `connected#1 message#1×256 disconnected#1 drained#1`. */
export function summarize(events) {
  const runs = [];
  for (const event of events) {
    const type = event.connectionId === undefined ? event.type : `${event.type}#${event.connectionId}`;
    const last = runs.at(-1);
    if (last?.type === type) last.count++; else runs.push({ type, count: 1 });
  }
  return runs.map(({ type, count }) => (count > 1 ? `${type}×${count}` : type)).join(' ');
}

/**
 * One receiver whose events are recorded. `hook` runs inside the receiver callback after recording, so a stall there
 * holds back every later event. Frames are released before the hook unless `releaseFrames` is false.
 */
export function openChannel(t, hook, { maxFrames = 2, maxBytes = 1 << 20, budget, releaseFrames = true, framePolicy } = {}) {
  const events = [];
  const waiters = new Set();
  const receiver = createReceiver({
    maxFrames, maxBytes, budget: budget ?? createBudget(maxBytes), displayAdapter, readbackTimeoutMs: 10000, framePolicy,
  }, event => {
    events.push(event);
    if (event.type === 'frame' && releaseFrames) receiver.release(event.deliveryId);
    hook?.(event, receiver);
    for (const waiter of [...waiters]) waiter();
  });
  t?.after(() => within(receiver.close(), 15000));
  return {
    receiver, events,
    count: type => events.filter(event => event.type === type).length,
    /** Resolve once `condition` holds over the recorded events; reject naming `label` and the events after `ms`. */
    async waitFor(label, condition, ms) {
      if (condition(events)) return;
      let check;
      const met = new Promise(resolve => { check = () => { if (condition(events)) resolve(); }; waiters.add(check); });
      try {
        if (await within(met, ms) === 'timeout') throw new Error(`Timed out after ${ms} ms waiting for ${label}; events: ${summarize(events)}`);
      } finally { waiters.delete(check); }
    },
  };
}

/** Start the backlog producer with `<tx> <mode> key=value...`; `t` kills it when the test ends. */
export function startProducer(t, tx, mode, options = {}) {
  const args = [tx, mode, ...Object.entries(options).map(([key, value]) => `${key}=${value}`)];
  const child = spawn(producerPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const lines = [], listeners = new Set();
  let buffer = '', stderr = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      lines.push(buffer.slice(0, newline).trim().replace(/^\d+ /, ''));
      buffer = buffer.slice(newline + 1);
    }
    for (const listener of [...listeners]) listener();
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  // 'close' follows the last output; 'exit' can precede it.
  const exited = once(child, 'close');
  void exited.catch(() => {});
  const line = word => lines.find(text => text.split(' ')[0] === word);
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) { await exited; return; }
    child.kill('SIGKILL'); await exited;
  };
  t?.after(kill);
  return {
    child, lines, exited, line, kill, stderr: () => stderr,
    /** The first line whose word is one of `words`, or undefined when `ms` elapses first. */
    async waitLine(words, ms) {
      const find = () => words.map(line).find(text => text !== undefined);
      let listener;
      const found = new Promise(resolve => {
        listener = () => { const text = find(); if (text !== undefined) resolve(text); };
        listeners.add(listener); listener();
        void exited.then(() => listener());
      });
      try { const text = await within(found, ms); return text === 'timeout' ? undefined : text; }
      finally { listeners.delete(listener); }
    },
  };
}
