/** Exercise independent LibreOffice processes sharing one native display budget. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditorTransport } from '../packages/entry/src/editor-transport.ts';
import { nativeEnvironment } from '../packages/entry/src/native.ts';
import { buildGraphiteObserver } from './build-graphite-observer.mjs';

assert(['darwin', 'win32'].includes(process.platform), 'Shared-frame observation requires macOS or Windows hardware.');
assert.equal(process.argv.length, 6, 'Usage: node --import tsx/esm scripts/verify-graphite-lifecycle.mjs <sdk-root> <native-package> <output-parent> <node-include>');
const root = fileURLToPath(new URL('..', import.meta.url));
const [sdk, runtime, parent, nodeInclude] = process.argv.slice(2).map(path => resolve(path));
await mkdir(parent, { recursive: true });
const output = await mkdtemp(resolve(parent, 'graphite-lifecycle-'));
const manifest = JSON.parse(await readFile(resolve(runtime, 'prebuilds.json'), 'utf8'));
assert.equal(manifest.platform, `${process.platform}-${process.arch}`);
const { inspect } = buildGraphiteObserver(sdk, output, nodeInclude);
const { createBudget, createReceiver } = await import(pathToFileURL(resolve(sdk, 'index.mjs')));
const displayAdapter = process.env.DSH_FRAME_FORWARDING_DISPLAY_ADAPTER ?? null;
assert(process.platform !== 'win32' || displayAdapter, 'Set DSH_FRAME_FORWARDING_DISPLAY_ADAPTER to the observed Windows GPU LUID');
const frameBytes = 960 * 640 * 4;
// Each Windows relay may hold one source, one target and two staging textures.
const viewBytes = frameBytes * (process.platform === 'win32' ? 4 : 1);
const sharedBudgetBytes = 2 * viewBytes;
const budget = createBudget(sharedBudgetBytes);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let callbackFailure;
const waitFor = async (predicate, name) => {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (callbackFailure) throw callbackFailure;
    if (Date.now() >= deadline) throw new Error(`${name} timed out`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};
const sessions = [];
try {
  for (const [kind, extension] of [['writer', 'docx'], ['calc', 'xlsx']]) {
    const directory = resolve(output, kind), profile = resolve(directory, 'profile');
    await mkdir(profile, { recursive: true });
    const input = resolve(directory, 'input.' + extension);
    await copyFile(resolve(root, 'test/fixtures/color-blocks.' + extension), input);
    const program = resolve(runtime, manifest.engine.programDirectory);
    const transport = new EditorTransport(resolve(runtime, manifest.engine.executable), ['--operation', 'edit', '--render-backend', 'graphite', '--program-directory', program, '--input-path', input, '--scratch-directory', directory, '--profile-directory', profile, '--writable', 'true', '--max-output-bytes', '67108864', '--max-image-resolution', '4096'], nativeEnvironment(profile, program), 30000, 4096 * 4096 * 4, new AbortController().signal, 128 * 1024 * 1024);
    const frames = [], controls = [], failures = [];
    transport.onEvent(event => { if (event.kind === 'failure') failures.push(event.error.message); });
    const session = { kind, transport, frames, failures, held: new Map(), observations: [], receiver: undefined };
    sessions.push(session);
    const geometry = (await transport.opened()).control;
    const receiver = createReceiver({ budget, maxFrames: 1, maxBytes: viewBytes, displayAdapter, readbackTimeoutMs: 10000 }, event => {
      if (event.type === 'frame') {
        session.observations.push({ frameId: event.frameId, deliveryId: event.deliveryId,
          adapterId: event.adapterId, presentationAdapterId: event.presentationAdapterId, displayAdapter, transport: event.transport });
        try {
          assert.equal(event.transport, 'shared-texture');
          const hash = digest(inspect(event.handle, event.width, event.height));
          frames.push({ event, hash });
          session.held.set(event.deliveryId, { event, hash });
        } catch (error) {
          callbackFailure ??= error;
          receiver.release(event.deliveryId);
        }
      } else controls.push(event);
    });
    session.receiver = receiver;
    await transport.request({ op: 'attachSurfaceTransport', tx: receiver.tx, timeoutMs: 5000 });
    const connected = controls.find(event => event.type === 'connected');
    assert.equal(connected?.pid, transport.processId);
    receiver.send(connected.connectionId, JSON.stringify({ type: 'viewport', requestId: 'ready', viewport: { version: 1, width: 960, height: 640, deviceScaleFactor: 1, visible: true } }));
    await waitFor(() => controls.some(event => event.type === 'message' && JSON.parse(event.text).type === 'viewport-applied'), kind + ' viewport');
    session.paint = requestId => transport.request({ op: 'paintSurface', x: 0, y: 0, width: Math.min(geometry.width, 14400), height: Math.min(geometry.height, 9600), pixelWidth: 960, pixelHeight: 640, surface: { requestId, generation: 1 } });
    await session.paint('initial');
    await waitFor(() => frames.length === 1, kind + ' initial frame');
  }
  assert.notEqual(sessions[0].transport.processId, sessions[1].transport.processId);
  const pending = sessions.map(session => session.paint('after-credit'));
  // Both requests are accepted by stdio but remain blocked by retained consumer frames.
  await new Promise(resolve => setTimeout(resolve, 150));
  for (const session of sessions) {
    assert.equal(session.frames.length, 1);
    const old = session.frames[0];
    assert.equal(digest(inspect(old.event.handle, old.event.width, old.event.height)), old.hash);
  }
  const release = session => {
    for (const [id] of session.held) {
      assert.equal(session.receiver.release(id), true);
      assert.equal(session.receiver.release(id), false);
      session.held.delete(id);
    }
  };
  release(sessions[0]);
  await pending[0];
  await waitFor(() => sessions[0].frames.length === 2, 'first resumed producer');
  assert.equal(sessions[1].frames.length, 1, 'One producer release must not bypass another producer frame limit');
  release(sessions[1]);
  await pending[1];
  await waitFor(() => sessions[1].frames.length === 2, 'second resumed producer');
  const killed = sessions[0];
  process.kill(killed.transport.processId, 'SIGKILL');
  await waitFor(() => killed.failures.length > 0, 'producer death');
  const retained = killed.frames.at(-1);
  assert.equal(digest(inspect(retained.event.handle, retained.event.width, retained.event.height)), retained.hash);
  assert((await sessions[1].transport.request({ op: 'info' })).control.width > 0, 'Independent producer must survive peer death');
  release(killed);
  release(sessions[1]);
  await sessions[1].paint('peer-exited');
  await waitFor(() => sessions[1].frames.length === 3, 'surviving producer frame');
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ platform: manifest.platform, engineSha256: digest(await readFile(resolve(runtime, manifest.engine.executable))), independentProcesses: true, sharedBudgetBytes, retainedFrameBackpressure: true, duplicateReleaseRejected: true, retainedFrameAfterProducerDeath: true, peerContinuesRendering: true, processes: sessions.map(session => ({ kind: session.kind, pid: session.transport.processId, frames: session.frames.length })) }, null, 2) + '\n');
  console.log(output);
} finally {
  for (const session of sessions) {
    if (session.receiver) {
      for (const [id] of session.held) session.receiver.release(id);
      await session.receiver.close();
    }
    await session.transport.close();
  }
  await writeFile(resolve(output, 'frame-observations.json'), JSON.stringify({ sessions: sessions.map(session => ({ kind: session.kind, frames: session.observations })), callbackFailure: callbackFailure?.message }, null, 2) + '\n');
}
