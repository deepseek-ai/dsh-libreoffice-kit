/** Real GPU writer ownership, legacy copying, and bounded receiver readiness. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBudget, createReceiver } from './sdk-fixture.mjs';
import { displayAdapter, readSharedFrame } from './gpu-fixture.mjs';

let executable;
if (process.platform === 'win32') {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-keyed-writer-'));
  after(async () => {
    if (dirname(resolve(temporary)) !== resolve(tmpdir())) throw new Error('Invalid writer fixture directory');
    await rm(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const root = fileURLToPath(new URL('../', import.meta.url));
  executable = join(temporary, 'writer.exe');
  const build = spawnSync('cl', ['/nologo', '/std:c++17', '/EHsc', '/MD', '/Iinclude', '/Isrc',
    'test/keyed-producer.cc', 'src/transport.cc', `/Fo${temporary}/`, `/Fe${executable}`, '/link',
    'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'bcrypt.lib', 'user32.lib'],
  { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(build.error, undefined, `${build.error}\n${build.stdout}\n${build.stderr}`);
  assert.equal(build.signal, null, build.stdout + build.stderr);
  assert.equal(build.status, 0, build.stdout + build.stderr);
}
const options = { skip: process.platform !== 'win32', timeout: 30000 };
const frameBytes = 1024 * 1024 * 4;

function session(t, mode) {
  const events = [], waiters = [], held = new Set();
  const push = event => {
    if (event.type === 'frame') held.add(event.deliveryId);
    events.push(event);
    for (const notify of waiters.splice(0)) notify();
  };
  const maxBytes = frameBytes * (mode === 'legacy' ? 2 : 1);
  const receiver = createReceiver({ maxFrames: 1, maxBytes, budget: createBudget(maxBytes),
    displayAdapter, readbackTimeoutMs: mode === 'held' ? 1000 : 10000 }, push);
  const child = spawn(executable, [receiver.tx, mode], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  const done = once(child, 'exit');
  void done.catch(() => {});
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', error => push({ type: 'error', text: error.message }));
  child.on('exit', (code, signal) => push({ type: 'process-exit', text: `Writer exited: ${code}/${signal}` }));
  t.after(async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await done;
    } finally {
      for (const id of held) receiver.release(id);
      await receiver.close();
    }
  });
  return {
    receiver, child, events,
    async next(type) {
      while (true) {
        const index = events.findIndex(event => event.type === type);
        if (index >= 0) return events.splice(index, 1)[0];
        const failure = events.find(event => event.type === 'error' || event.type === 'failed'
          || (event.type === 'disconnected' && event.text && type !== 'disconnected'));
        if (failure) throw new Error(failure.text + stderr);
        const exited = events.find(event => event.type === 'process-exit');
        if (exited) throw new Error(exited.text + stderr);
        await new Promise((resolve, reject) => {
          if (t.signal.aborted) { reject(t.signal.reason); return; }
          const aborted = () => reject(t.signal.reason);
          t.signal.addEventListener('abort', aborted, { once: true });
          waiters.push(() => { t.signal.removeEventListener('abort', aborted); resolve(); });
        });
      }
    },
    release(frame) { assert.equal(receiver.release(frame.deliveryId), true); held.delete(frame.deliveryId); },
    async finished() { assert.deepEqual(await done, [0, null], stderr); },
  };
}

async function checkFrames(s, keyed) {
  const accepted = JSON.parse((await s.next('message')).text);
  assert.equal(accepted.sourceBudget, frameBytes);
  for (const [id, pixel] of [[151, [51, 102, 204, 255]], [152, [204, 51, 102, 255]]]) {
    const frame = await s.next('frame');
    assert.equal(frame.frameId, id);
    assert.equal(frame.sourceKeyedMutex, keyed);
    assert.deepEqual(readSharedFrame(frame), Buffer.alloc(frameBytes, Buffer.from(pixel)));
    s.release(frame);
  }
  await s.finished();
}

test('keyed writer submits queued GPU clears and reuses only the released surface', options, async t => {
  await checkFrames(session(t, 'keyed'), true);
});

test('legacy writer retains the completed-write copy path and factor-two budget', options, async t => {
  await checkFrames(session(t, 'legacy'), false);
});

test('a claimed keyed capability cannot bypass the texture descriptor', options, async t => {
  const s = session(t, 'forged');
  assert.match((await s.next('disconnected')).text, /declared keyed mutex.*legacy texture/i);
  assert.equal(s.events.some(event => event.type === 'frame'), false);
  s.child.stdin.end('\n');
  await s.finished();
});

test('a held writer lock produces a bounded diagnostic and a fresh session can render', options, async t => {
  const held = session(t, 'held');
  assert.match((await held.next('disconnected')).text, /keyed mutex.*(timeout|timed out|258)/i);
  assert.equal(held.child.exitCode, null, 'The receiver failed while the violating writer was still alive');
  assert.equal(held.events.some(event => event.type === 'frame'), false);
  held.child.stdin.end('\n');
  await held.finished();
  await held.receiver.close();
  await checkFrames(session(t, 'keyed'), true);
});
