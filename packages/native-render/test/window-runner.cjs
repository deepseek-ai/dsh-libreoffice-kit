/** Private Electron fixture uses real OS input and pixels, with bounded GPU completion controls. */
const { app, BrowserWindow, Menu, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');
const temporary = process.argv[2], report = { cases: [] };
for (const name of ['userData', 'sessionData']) {
  const directory = join(temporary, name); mkdirSync(directory, { recursive: true }); app.setPath(name, directory);
}
const binding = require(join(temporary, 'prebuilds', `win32-${process.arch}`, 'render.node'));
let win, live;
const sessions = new Set();
const deadline = setTimeout(() => {
  writeFileSync(join(temporary, 'result.json'), JSON.stringify({ ...report, failure: 'Native window fixture timed out' }, null, 2));
  app.exit(99);
}, 60000);
async function until(predicate, label, expectedFailure = false) {
  const expires = Date.now() + 8000;
  while (!await predicate()) {
    if (!expectedFailure && live?.errors.length) throw new Error(live.errors.join('\n'));
    if (Date.now() >= expires) throw new Error(`Timed out: ${label}`);
    await delay(5);
  }
}
const geometry = visible => ({ x: 32, y: 32, width: 192, height: 192, clip: { x: 32, y: 32, width: 192, height: 192 }, visible });
(async () => {
  await app.whenReady();
  win = new BrowserWindow({ width: 480, height: 360, show: true, webPreferences: { sandbox: true } });
  win.setMenu(null);
  await win.loadURL('data:text/html,' + encodeURIComponent(`<body style="margin:0;background:rgb(0,128,0)"><script>
    window.clicks=0;window.wheels=0;document.addEventListener('click',()=>window.clicks++);document.addEventListener('wheel',()=>window.wheels++);
    </script></body>`));
  win.show(); win.setAlwaysOnTop(true); win.focus();
  const hwnd = win.getNativeWindowHandle();
  report.rendererOriginWithoutMenu = binding.inspect(hwnd).children.find(child => child.class === 'Chrome_RenderWidgetHostHWND');
  win.setMenu(Menu.buildFromTemplate([{ label: 'Fixture', submenu: [{ label: 'Item', enabled: false }] }]));
  await new Promise(resolve => setImmediate(resolve));
  report.rendererOriginWithMenu = binding.inspect(hwnd).children.find(child => child.class === 'Chrome_RenderWidgetHostHWND');
  win.setMenu(null);
  const sdk = await import(pathToFileURL(join(temporary, 'index.mjs')).href);
  await until(() => {
    const { pixels, ...desktop } = binding.desktop(hwnd);
    report.desktopPreflight = desktop;
    return desktop.samples.every(sample => sample.root.handle === desktop.parent.handle);
  }, 'fixture owns desktop sample points');
  const bytes = 64 * 64 * 4;
  function session({ timeout = 10000, sharedBudget } = {}) {
    const events = [], errors = [];
    const budget = sharedBudget ?? binding.createBudget(8 * bytes);
    const { native, endpoint } = binding.create(3, 8 * bytes, event => {
      events.push(event); if (event.type === 'error') errors.push(event.text);
    }, budget, '', timeout, true, true, hwnd);
    const producer = sdk.createProducer({ endpoint, maxPendingOperations: 16, operationTimeoutMs: 10000 }, event => {
      if (event.type === 'error') errors.push(event.text);
    });
    void producer.ready.catch(() => {});
    binding.bind(native, process.pid);
    let closing;
    const s = { native, producer, events, errors, frames: () => events.filter(event => event.type === 'presented'),
      async send(id, color = id, width = 64, height = 64) {
        await producer.ready; const surface = await producer.acquire(width, height); const pixels = Buffer.alloc(width * height * 4);
        for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([20, 40, color, 255], offset);
        await surface.writeBgra(pixels, width * 4); await surface.submit(id, JSON.stringify({ color }));
      },
      close() { return closing ??= (async () => {
        binding.control(native, 0); await producer.close(); await binding.close(native);
        if (!sharedBudget) assert.equal(binding.stats(native).budget, 0);
        sessions.delete(s);
      })(); },
    };
    sessions.add(s); live = s; return s;
  }
  assert.throws(() => sdk.createReceiver({ maxFrames: 3, maxBytes: 8 * bytes, budget: sdk.createBudget(8 * bytes),
    displayAdapter: null, readbackTimeoutMs: 10000, presentation: 'native-window', parentWindow: hwnd, framePolicy: 'ordered' }, () => {}), /requires latest/);
  assert.throws(() => sdk.createReceiver({ maxFrames: 3, maxBytes: 8 * bytes, budget: sdk.createBudget(8 * bytes),
    displayAdapter: null, readbackTimeoutMs: 10000, presentation: 'native-window', parentWindow: Buffer.alloc(8) }, () => {}), /parent HWND/);
  report.cases.push('ordered delivery and invalid parent rejected');
  let s = session();
  binding.setGeometry(s.native, geometry(true)); binding.control(s.native, 48);
  await s.send(1);
  await until(() => binding.stats(s.native).uploadRetries >= 3, 'nonblocking upload retries');
  assert.equal(binding.stats(s.native).uploadSpins, 0, 'upload retries must wait between attempts');
  assert.equal(binding.stats(s.native).changedDeadlines, 0, 'upload retries retain the operation deadline');
  binding.control(s.native, 32);
  await until(() => s.frames().some(frame => frame.frameId === 1), 'retrying upload resumes');
  await s.close();
  s = session({ timeout: 1000 });
  binding.setGeometry(s.native, geometry(true)); binding.control(s.native, 48); await s.send(2);
  await until(() => s.errors.some(error => /image upload timed out/.test(error)), 'upload operation deadline', true);
  assert.equal(binding.stats(s.native).uploadSpins, 0);
  assert.equal(binding.stats(s.native).changedDeadlines, 0);
  await s.close();
  report.cases.push('nonblocking upload retries wait, retain their deadline, resume, and time out');
  for (const expires of [false, true]) {
    s = session({ timeout: expires ? 1000 : 10000 });
    binding.setGeometry(s.native, geometry(true)); binding.control(s.native, 3);
    await s.send(51, 151);
    await until(() => binding.stats(s.native).sources > 0, 'capture source copy');
    const beforeFlip = binding.stats(s.native).flipWaits;
    binding.control(s.native, 1);
    await until(() => binding.stats(s.native).sources === 0 && binding.stats(s.native).flipWaits > beforeFlip, 'capture awaits flip after source release');
    const blockedFlip = binding.stats(s.native).flipWaits;
    const screenshot = binding.capture(s.native).then(value => ({ value }), error => ({ error }));
    await until(() => binding.stats(s.native).flipWaits > blockedFlip, 'capture sleeps while flip is blocked');
    assert.equal(binding.stats(s.native).capturePending, 1, 'an in-flight image keeps capture pending');
    assert.equal(s.frames().length, 0);
    if (expires) {
      let outcome;
      void screenshot.then(value => { outcome = value; });
      const update = setInterval(() => binding.setGeometry(s.native, geometry(true)), 50);
      try { await until(() => outcome, 'capture fixed deadline while geometry changes'); }
      finally { clearInterval(update); }
      assert.match(outcome.error?.message ?? '', /timed out waiting for presentation/);
      assert.deepEqual(s.errors, [], 'capture timeout leaves the receiver usable');
      binding.control(s.native, 0);
      await until(() => s.frames().length > 0, 'presentation after capture timeout');
      assert.equal((await binding.capture(s.native)).frameId, 51);
    } else {
      const waits = binding.stats(s.native).flipWaits;
      await delay(50);
      assert.equal(binding.stats(s.native).flipWaits, waits, 'blocked capture has no polling wakeups');
      binding.control(s.native, 0);
      const outcome = await screenshot;
      assert.equal(outcome.error, undefined);
      assert.equal(outcome.value.frameId, 51);
      assert.deepEqual([...nativeImage.createFromBuffer(outcome.value.image).toBitmap().subarray(0, 4)], [20, 40, 151, 255]);
      assert.ok(s.frames().some(frame => frame.frameId === 51));
    }
    await s.close();
  }
  report.cases.push('capture waits for an in-flight presentation without polling, preserves its deadline, and leaves the receiver usable after timeout');
  s = session();
  const readbackBefore = binding.stats(s.native).readbacks;
  binding.setGeometry(s.native, geometry(true)); binding.control(s.native, 34); await s.send(31);
  await until(() => binding.stats(s.native).readbacks === readbackBefore + 1, 'blocked source readback');
  await s.send(32); await s.send(33);
  await until(() => binding.sourceState(s.native).queued.length === 2, 'two unread source frames');
  assert.deepEqual(binding.sourceState(s.native).queued, [32, 33]);
  binding.setGeometry(s.native, geometry(false)); binding.control(s.native, 32);
  await until(() => binding.sourceState(s.native).sources.length === 2, 'in-progress source copy completes while hidden');
  const hiddenSources = binding.sourceState(s.native);
  assert.deepEqual(hiddenSources, { queued: [32, 33], sources: [32, 33] });
  await delay(50);
  assert.deepEqual(binding.sourceState(s.native), hiddenSources);
  assert.equal(binding.stats(s.native).readbacks, readbackBefore + 1);
  binding.setGeometry(s.native, geometry(true));
  await until(() => s.frames().some(frame => frame.frameId === 33), 'restored viewport reads the newest queued source');
  assert.equal(binding.stats(s.native).readbacks, readbackBefore + 2, 'superseded unread source must not be copied');
  assert.ok(!s.frames().some(frame => frame.frameId === 32));
  await s.close();
  report.cases.push('hidden sources retain credit; restore releases superseded unread frames without GPU copies');
  s = session(); binding.setGeometry(s.native, geometry(true)); await s.send(34);
  await until(() => s.frames().length > 0, 'raw-source migration fixture');
  const sourceAdapter = s.frames()[0].adapterId, beforeAdapter = s.frames().length;
  binding.selectAdapter(s.native, sourceAdapter);
  await until(() => s.frames().length > beforeAdapter && s.frames().at(-1).presentationAdapterId === sourceAdapter, 'same-adapter pending source');
  binding.control(s.native, 1); await s.send(35);
  await until(() => binding.sourceState(s.native).queued.length === 0 && binding.sourceState(s.native).sources.includes(35), 'raw source awaits flip');
  binding.control(s.native, 99); await s.send(36);
  await until(() => binding.stats(s.native).readbackControls === 99 && binding.stats(s.native).readbackPolls >= 3, 'new source readback blocked');
  binding.control(s.native, 98);
  await until(() => binding.stats(s.native).readbackControls === 98 && binding.stats(s.native).readbackPolls >= 3, 'raw pending source awaits current readback');
  assert.equal(binding.stats(s.native).readbackSpins, 0, 'pending migration must wait for in-progress source readback');
  binding.control(s.native, 32);
  await until(() => s.frames().some(frame => frame.frameId === 36), 'latest source replaces migrated raw pending frame');
  assert.ok(!s.frames().some(frame => frame.frameId === 35));
  binding.selectAdapter(s.native, ''); await s.close();
  report.cases.push('raw pending source waits for an existing readback after adapter migration');
  const sharedBudget = binding.createBudget(16 * bytes);
  s = session({ sharedBudget });
  const peer = session({ sharedBudget });
  binding.setGeometry(s.native, geometry(true));
  binding.setGeometry(peer.native, { x: 256, y: 32, width: 128, height: 192, clip: { x: 256, y: 32, width: 128, height: 192 }, visible: true });
  await s.send(41, 141); await peer.send(42, 142);
  const color = red => red | (40 << 8) | (20 << 16);
  await until(() => binding.pixel(hwnd, 96, 96) === color(141) && binding.pixel(hwnd, 300, 96) === color(142), 'two independent native children');
  assert.equal(binding.inspect(hwnd).children.filter(child => child.class === 'DSH.NativeRender.Viewport').length, 2);
  await s.close();
  assert.equal(binding.inspect(hwnd).children.filter(child => child.class === 'DSH.NativeRender.Viewport').length, 1);
  await peer.send(43, 143, 128, 32);
  await until(() => binding.pixel(hwnd, 300, 96) === color(143), 'surviving native child');
  const resized = await binding.capture(peer.native);
  assert.equal(resized.width, 128); assert.equal(resized.height, 32);
  assert.deepEqual(nativeImage.createFromBuffer(resized.image).getSize(), { width: 128, height: 32 });
  assert.ok(binding.stats(peer.native).budget > 0);
  await peer.close(); assert.equal(binding.stats(peer.native).budget, 0);
  report.cases.push('two native children share a budget; closing one preserves the other through a source-size change');
  s = session();
  binding.setGeometry(s.native, geometry(true));
  await s.producer.ready;
  await delay(100);
  assert.equal(binding.stats(s.native).budget, 0);
  await assert.rejects(binding.capture(s.native), /no retained/);
  await s.send(1, 200);
  await until(() => s.frames().length >= 1, 'first presented image');
  const frame = s.frames()[0];
  assert.equal(frame.width, 64); assert.equal(frame.handle, undefined); assert.equal(frame.deliveryId, undefined);
  assert.equal(JSON.parse(frame.metadata).color, 200);
  const capturing = binding.capture(s.native);
  assert.throws(() => binding.capture(s.native), /already in progress/);
  const captured = await capturing;
  assert.equal(captured.frameId, 1); assert.equal(captured.presentationAdapterId, frame.presentationAdapterId);
  const decoded = nativeImage.createFromBuffer(captured.image);
  assert.deepEqual(decoded.getSize(), { width: 64, height: 64 }); assert.deepEqual([...decoded.toBitmap().subarray(0, 4)], [20, 40, 200, 255]);
  const colors = { red: 200 | (40 << 8) | (20 << 16), green: 128 << 8 };
  report.window = binding.inspect(hwnd); report.firstPixel = binding.pixel(hwnd, 96, 96);
  await until(() => binding.pixel(hwnd, 96, 96) === colors.red, 'desktop native pixels');
  report.window = binding.inspect(hwnd);
  const child = report.window.children.find(child => child.class === 'DSH.NativeRender.Viewport');
  assert.equal(child.thread, report.window.thread);
  assert.equal(binding.input(hwnd, 96, 96, 0), 2);
  await until(() => win.webContents.executeJavaScript('window.clicks === 1'), 'DOM click through native child');
  assert.equal(binding.input(hwnd, 96, 96, 120), 1);
  await until(() => win.webContents.executeJavaScript('window.wheels === 1'), 'DOM wheel through native child');
  assert.equal(binding.inspect(hwnd).children[0].class, 'DSH.NativeRender.Viewport');
  report.cases.push('desktop pixels, PNG association, click and wheel pass through');
  binding.setGeometry(s.native, { ...geometry(true), clip: { x: 96, y: 96, width: 64, height: 64 } });
  await until(() => binding.pixel(hwnd, 48, 48) === colors.green && binding.pixel(hwnd, 120, 120) === colors.red, 'clipped native child');
  binding.setGeometry(s.native, geometry(false));
  await until(() => binding.pixel(hwnd, 96, 96) === colors.green, 'hidden child');
  await delay(50);
  const before = binding.stats(s.native), frameCount = s.frames().length, cpu = binding.receiverCpu(s.native);
  await delay(10000);
  assert.deepEqual(binding.stats(s.native), before); assert.equal(s.frames().length, frameCount);
  report.hiddenReceiverCpuMs = binding.receiverCpu(s.native) - cpu;
  binding.setGeometry(s.native, geometry(true));
  await until(() => s.frames().length > frameCount && binding.pixel(hwnd, 96, 96) === colors.red, 'static image restore');
  assert.equal(s.frames().at(-1).frameId, 1);
  await delay(50);
  const visibleBefore = binding.stats(s.native), visibleFrames = s.frames().length, visibleCpu = binding.receiverCpu(s.native);
  await delay(10000);
  assert.deepEqual(binding.stats(s.native), visibleBefore); assert.equal(s.frames().length, visibleFrames);
  report.visibleReceiverCpuMs = binding.receiverCpu(s.native) - visibleCpu;
  report.cases.push('clipping, 10 s idle without copies, static restore without source submission');
  if (frame.adapterId !== frame.presentationAdapterId) {
    binding.selectAdapter(s.native, frame.adapterId);
    await until(() => s.frames().at(-1).presentationAdapterId === frame.adapterId, 'retained image moves to another adapter');
    const migrated = await binding.capture(s.native);
    assert.equal(migrated.frameId, 1); assert.equal(migrated.presentationAdapterId, frame.adapterId);
    assert.deepEqual([...nativeImage.createFromBuffer(migrated.image).toBitmap().subarray(0, 4)], [20, 40, 200, 255]);
    await s.send(2, 122);
    await until(() => s.frames().some(frame => frame.frameId === 2), 'same-adapter source after migration');
    binding.selectAdapter(s.native, '');
    await until(() => s.frames().at(-1).presentationAdapterId === frame.presentationAdapterId, 'retained image returns to display adapter');
    assert.equal(s.frames().at(-1).frameId, 2);
    report.cases.push('injected display-adapter changes transfer the static image and switch source paths on distinct D3D adapters');
  }
  await s.close();
  assert.ok(!binding.inspect(hwnd).children.some(child => child.class === 'DSH.NativeRender.Viewport'));
  s = session();
  binding.setGeometry(s.native, geometry(true));
  binding.control(s.native, 3);
  await s.send(11, 111);
  await until(() => binding.stats(s.native).sources > 0, 'source submitted');
  const held = binding.stats(s.native).sources;
  await delay(50); assert.equal(binding.stats(s.native).sources, held); assert.equal(s.frames().length, 0);
  binding.control(s.native, 1);
  await until(() => binding.stats(s.native).sources === 0, 'source credit returned before flip');
  for (const id of [12, 13, 14, 15]) await s.send(id, id);
  await delay(30); assert.equal(s.frames().length, 0);
  binding.control(s.native, 0);
  await until(() => s.frames().some(frame => frame.frameId === 15), 'newest pending image presented');
  const ids = s.frames().map(frame => frame.frameId);
  assert.ok(ids.every((id, index) => !index || id >= ids[index - 1]));
  assert.ok(ids.length < 5); assert.ok(binding.stats(s.native).budget <= 8 * bytes);
  const newest = await binding.capture(s.native); assert.equal(newest.frameId, 15);
  report.cases.push('source fence retains credit; completed copy releases before flip; newest pending frame wins');
  binding.control(s.native, 4); await s.send(16, 116);
  await until(() => binding.stats(s.native).occluded, 'occluded present');
  const occludedBefore = binding.stats(s.native), occludedFrames = s.frames().length;
  await delay(50); assert.deepEqual(binding.stats(s.native), occludedBefore); assert.equal(s.frames().length, occludedFrames);
  binding.control(s.native, 8);
  await until(() => s.frames().some(frame => frame.frameId === 16), 'occlusion event restores without geometry change');
  report.cases.push('occlusion stops work and an occlusion event restores the retained image');
  await s.close();
  s = session(); binding.setGeometry(s.native, geometry(true)); await s.send(21, 121);
  await until(() => s.frames().length > 0, 'replacement receiver');
  assert.equal(s.frames()[0].frameId, 21); await s.close(); live = null;
  report.cases.push('replacement receiver has no stale frames and every close returns budget and destroys HWND');
  report.passed = true;
})().catch(async error => {
  report.failure = error.stack;
  if (live) { report.events = [...live.events]; report.stats = binding.stats(live.native); }
  report.sessions = [...sessions].map(session => ({ events: [...session.events], stats: binding.stats(session.native) }));
  if (win && !win.isDestroyed()) {
    const hwnd = win.getNativeWindowHandle();
    report.window = binding.inspect(hwnd);
    report.bounds = win.getBounds();
    report.contentBounds = win.getContentBounds();
    report.visible = win.isVisible();
    report.minimized = win.isMinimized();
    report.focused = win.isFocused();
    // Sample both child rectangles and the HTML background before teardown removes the failed presentation.
    report.desktopPixels = [[96, 96], [300, 96], [8, 8]].map(([x, y]) => ({ x, y, color: binding.pixel(hwnd, x, y) }));
    try {
      const { pixels, ...desktop } = binding.desktop(hwnd);
      report.desktop = desktop;
      writeFileSync(join(temporary, 'failure-desktop.png'), nativeImage.createFromBitmap(pixels, desktop).toPNG());
      const html = await win.webContents.capturePage();
      writeFileSync(join(temporary, 'failure-html.png'), html.toPNG());
      report.captures = await Promise.all([...sessions].map(async (session, index) => {
        try {
          const frame = await binding.capture(session.native);
          writeFileSync(join(temporary, `failure-native-${index}.png`), frame.image);
          const { image, ...metadata } = frame;
          return metadata;
        } catch (captureError) { return { error: captureError.message }; }
      }));
    } catch (captureError) { report.captureError = captureError.message; }
  }
}).finally(async () => {
  for (const session of sessions) { try { await session.close(); } catch (error) { report.cleanup = error.stack; } }
  win?.destroy(); clearTimeout(deadline);
  writeFileSync(join(temporary, 'result.json'), JSON.stringify(report, null, 2)); app.exit(report.passed ? 0 : 1);
});
