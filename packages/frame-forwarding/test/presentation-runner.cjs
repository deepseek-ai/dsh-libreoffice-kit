/** Installed SDK-to-Electron communication with no native fixture compilation. */
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const [sdkRoot, electronEntry, temporary] = process.argv.slice(2);
const report = { released: [], captures: 0, errors: [] };
const phase = (name, details = {}) => {
  try {
    appendFileSync(join(temporary, 'phases.jsonl'), JSON.stringify({ at: new Date().toISOString(), phase: name, ...details }) + '\n');
  } catch (error) { report.failure ??= error.stack; }
};
phase('main-loaded', { arch: process.arch, electron: process.versions.electron });
let win, receiver, producer, ready = false, held = false;
app.on('window-all-closed', () => {});
app.on('child-process-gone', (_event, details) => phase('child-process-gone', details));
for (const name of ['userData', 'sessionData']) {
  const directory = join(temporary, name); mkdirSync(directory); app.setPath(name, directory);
}
const deadline = setTimeout(() => {
  writeFileSync(join(temporary, 'result.json'), JSON.stringify({ ...report, failure: 'Installed presentation timed out' }));
  app.exit(99);
}, 65000);
async function until(predicate, label) {
  const end = Date.now() + 15000;
  while (!predicate()) {
    if (report.errors.length) throw new Error(report.errors.join('\n'));
    if (Date.now() >= end) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}
(async () => {
  phase('sdk-import-start');
  const sdk = await import(pathToFileURL(join(sdkRoot, 'index.mjs')).href);
  const { detectFrameForwardingAdapter, sendFrameForwardingFrame } = await import(pathToFileURL(electronEntry).href);
  phase('sdk-imported');
  await app.whenReady();
  phase('adapter-probe-start', { hardwareAcceleration: app.isHardwareAccelerationEnabled(), features: app.getGPUFeatureStatus() });
  const adapter = await detectFrameForwardingAdapter(sdk.getAdapter, 15000, new AbortController().signal);
  phase('adapter-probe-finished', { adapter, features: app.getGPUFeatureStatus() });
  if (process.platform === 'win32') assert(adapter, 'Chromium adapter detection failed');
  win = new BrowserWindow({ width: 320, height: 240, show: true, webPreferences: {
    preload: join(temporary, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  phase('window-created');
  win.webContents.on('preload-error', (_event, path, error) => report.errors.push(`${path}: ${error.stack}`));
  win.webContents.on('render-process-gone', (_event, details) => report.errors.push(JSON.stringify(details)));
  ipcMain.on('presentation-observed', (event, value) => {
    if (event.sender !== win.webContents) return;
    try {
      if (value.error) throw new Error(value.error);
      if (value.ready) ready = true;
      if (value.held) held = true;
      if (value.png) {
        const image = nativeImage.createFromBuffer(Buffer.from(value.png));
        assert.deepEqual(image.getSize(), { width: 32, height: 32 });
        assert.deepEqual([...image.toBitmap().subarray(0, 4)], [20, 40, 100 + value.frameId, 255]);
        report.captures++;
      }
    } catch (error) { report.errors.push(error.stack); }
  });
  await win.loadFile(join(temporary, 'index.html'));
  await until(() => ready, 'sandboxed receiver and browser presenter ready');
  phase('renderer-ready');
  receiver = sdk.createReceiver({ maxFrames: 2, maxBytes: 1024 * 1024, budget: sdk.createBudget(1024 * 1024),
    displayAdapter: adapter, readbackTimeoutMs: 15000, presentation: 'shared-texture' }, event => {
    if (event.type === 'failed' || (event.type === 'disconnected' && event.text)) report.errors.push(event.text);
    if (event.type === 'frame') {
      assert.equal(event.transport, 'shared-texture');
      const metadata = { viewId: event.frameId === 4 ? 'unobserved' : 'view', frameId: event.frameId,
        generation: 1, revision: event.frameId, requestId: 'fixture', width: 32, height: 32,
        sourceKeyedMutex: event.sourceKeyedMutex };
      void sendFrameForwardingFrame(win.webContents.mainFrame, event, metadata, () => {
        report.released.push(event.frameId); receiver.release(event.deliveryId);
      }, error => {
        report.errors.push(error.stack);
        void receiver.close().catch(closeError => report.errors.push(closeError.stack));
      }).catch(error => { /* The failure callback records the error before releasing the delivery. */ });
    }
  });
  producer = sdk.createProducer({ tx: receiver.tx, maxPendingOperations: 4, operationTimeoutMs: 15000 }, event => {
    if (event.type === 'error') report.errors.push(event.text);
  });
  await producer.ready;
  for (const frameId of [1, 2, 3, 4]) {
    phase('frame-start', { frameId });
    const pixels = Buffer.alloc(32 * 32 * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([20, 40, 100 + frameId, 255], offset);
    const surface = await producer.acquire(32, 32);
    await surface.writeBgra(pixels, 32 * 4);
    await surface.submit(frameId, '{}');
    if (frameId <= 2) await until(() => report.captures === frameId && report.released.includes(frameId), 'paint, capture and GPU credit return');
    if (frameId === 3) {
      await until(() => held, 'lease held after listener revocation');
      assert(!report.released.includes(3), 'Revocation released an active lease');
      await win.webContents.executeJavaScript('window.finishPresentation()');
      await until(() => report.released.includes(3), 'explicit held lease release');
    }
    if (frameId === 4) await until(() => report.released.includes(4), 'unobserved texture release');
    phase('frame-finished', { frameId });
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
})().catch(error => { report.failure = error.stack; }).finally(async () => {
  phase('cleanup-start');
  try {
    if (producer) { await producer.close(); await producer.closed; }
    if (receiver) await receiver.close();
    if (win && !win.isDestroyed()) { const closed = once(win, 'closed'); win.destroy(); await closed; }
  } catch (error) { report.failure ??= error.stack; }
  phase('cleanup-finished', { failed: Boolean(report.failure) });
  clearTimeout(deadline);
  writeFileSync(join(temporary, 'result.json'), JSON.stringify(report, null, 2));
  app.exit(report.failure ? 1 : 0);
});
