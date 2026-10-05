/** Public-API window lifecycle against the installed addon, with no injected native controls. */
const { app, BrowserWindow, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const [sdkRoot, temporary] = process.argv.slice(2);
const report = { cases: [] };
app.on('window-all-closed', () => {});
for (const name of ['userData', 'sessionData']) {
  const directory = join(temporary, name); mkdirSync(directory, { recursive: true }); app.setPath(name, directory);
}
let win, receiver, producer;
const errors = [];
const deadline = setTimeout(() => {
  writeFileSync(join(temporary, 'result.json'), JSON.stringify({ ...report, failure: 'Installed native window timed out' }, null, 2));
  app.exit(99);
}, 35000);
const geometry = visible => ({ x: 32, y: 32, width: 128, height: 128,
  clip: { x: 32, y: 32, width: 128, height: 128 }, visible });
async function until(predicate, label) {
  const expires = Date.now() + 10000;
  while (!predicate()) {
    if (errors.length) throw new Error(errors.join('\n'));
    if (Date.now() >= expires) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}
async function closeSession() {
  try { if (producer) { await producer.close(); await producer.closed; producer = undefined; } }
  finally { if (receiver) { await receiver.close(); receiver = undefined; } }
}
(async () => {
  const sdk = await import(pathToFileURL(join(sdkRoot, 'index.mjs')).href);
  await app.whenReady();
  win = new BrowserWindow({ width: 320, height: 240, show: true, webPreferences: { sandbox: true } });
  win.setMenu(null);
  await win.loadURL('data:text/html,<body style="margin:0;background:green"></body>');
  win.show(); win.focus();
  const budget = sdk.createBudget(8 * 64 * 64 * 4);
  for (const frameId of [1, 2]) {
    const frames = [];
    receiver = sdk.createReceiver({ maxFrames: 3, maxBytes: 8 * 64 * 64 * 4, budget,
      displayAdapter: null, readbackTimeoutMs: 10000, presentation: 'native-window',
      parentWindow: win.getNativeWindowHandle() }, event => {
      if (event.type === 'presented') frames.push(event);
      if (event.type === 'error') errors.push(event.text);
    });
    receiver.setGeometry(geometry(true));
    producer = sdk.createProducer({ endpoint: receiver.endpoint, maxPendingOperations: 4, operationTimeoutMs: 10000 }, event => {
      if (event.type === 'error') errors.push(event.text);
    });
    receiver.bindProducer(process.pid);
    await producer.ready;
    const pixels = Buffer.alloc(64 * 64 * 4);
    for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([20, 40, 100 + frameId, 255], offset);
    const surface = await producer.acquire(64, 64);
    await surface.writeBgra(pixels, 64 * 4);
    await surface.submit(frameId, JSON.stringify({ frameId }));
    await until(() => frames.some(frame => frame.frameId === frameId), 'native image presentation');
    receiver.setGeometry(geometry(false));
    assert.equal((await receiver.capture()).frameId, frameId);
    const count = frames.length;
    receiver.setGeometry(geometry(true));
    await until(() => frames.length > count, 'retained image presentation after restore');
    const captured = await receiver.capture();
    assert.equal(captured.frameId, frameId);
    assert.equal(JSON.parse(captured.metadata).frameId, frameId);
    assert.deepEqual(nativeImage.createFromBuffer(captured.image).getSize(), { width: 64, height: 64 });
    assert.deepEqual([...nativeImage.createFromBuffer(captured.image).toBitmap().subarray(0, 4)], [20, 40, 100 + frameId, 255]);
    await closeSession();
    assert.deepEqual(errors, []);
    report.cases.push(`frame ${frameId}: presented, retained, captured, producer and receiver closed`);
  }
  const closed = once(win, 'closed'); win.destroy(); await closed;
  assert.equal(win.isDestroyed(), true);
  report.cases.push('parent window destroyed after replacement receiver closed');
  report.passed = true;
})().catch(async error => {
  report.failure = error.stack;
  if (receiver) {
    try { writeFileSync(join(temporary, 'failure-native.png'), (await receiver.capture()).image); }
    catch (captureError) { report.captureError = captureError.message; }
  }
}).finally(async () => {
  try { await closeSession(); }
  catch (error) { report.cleanup = error.stack; report.passed = false; }
  if (win && !win.isDestroyed()) { const closed = once(win, 'closed'); win.destroy(); await closed; }
  clearTimeout(deadline);
  writeFileSync(join(temporary, 'result.json'), JSON.stringify(report, null, 2));
  if (report.passed) app.quit(); else app.exit(1);
});
