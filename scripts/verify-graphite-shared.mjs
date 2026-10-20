/** Qualify actual editor shared targets; GPU readback occurs only in this observer. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { graphiteWriterFixture } from '../test/graphite-fixtures.mjs';
import { slideshowFixture } from '../test/native-editor-fixtures.mjs';
import { EditorTransport } from '../packages/entry/src/editor-transport.ts';
import { nativeEnvironment } from '../packages/entry/src/native.ts';
import { observeGraphiteOutput, assertDirectGraphiteOutput, assertGaneshOutput, compareSharedPixels, compareReferenceGeometry, verifyGraphiteCase } from './graphite-output-diagnostics.mjs';
import { buildGraphiteObserver } from './build-graphite-observer.mjs';
import { compareTileMosaic, renderTileMosaic } from './verify-tile-mosaic.mjs';
const backend = process.env.LIBREOFFICE_SHARED_BACKEND ?? 'graphite';
assert(['graphite', 'ganesh'].includes(backend), 'Unsupported shared GPU backend');
const root = fileURLToPath(new URL('..', import.meta.url));
assert(['darwin', 'win32'].includes(process.platform), 'Shared-frame observation requires macOS or Windows hardware.');
assert(process.argv.length >= 6 && process.argv.length <= 7, 'Usage: node --import tsx/esm scripts/verify-graphite-shared.mjs <sdk-root> <native-package> <output-parent> <node-include> [case]');
const dsh = resolve(process.argv[2]), runtime = resolve(process.argv[3]);
const manifest = JSON.parse(await readFile(runtime + '/prebuilds.json', 'utf8'));
assert.equal(manifest.platform, `${process.platform}-${process.arch}`);
const { createReceiver, createBudget } = await import(pathToFileURL(resolve(dsh, 'index.mjs')));
const displayAdapter = process.env.DSH_FRAME_FORWARDING_DISPLAY_ADAPTER ?? null;
assert(process.platform !== 'win32' || displayAdapter, 'Set DSH_FRAME_FORWARDING_DISPLAY_ADAPTER to the observed Windows GPU LUID');
const parent = resolve(process.argv[4]);
await mkdir(parent, { recursive: true });
const out = await mkdtemp(parent + `/${backend}-shared-`);
const { inspect, visibleWindowCount } = buildGraphiteObserver(dsh, out, process.argv[5]);
const digest = b => createHash('sha256').update(b).digest('hex');
const engineSha256 = digest(await readFile(resolve(runtime, manifest.engine.executable)));
const cases = [], outputDiagnostics = [];
const maxBytes = 64 * 1024 * 1024;
const budget = createBudget(maxBytes);
const fixtures = [['writer', 'docx'], ['calc', 'xlsx'], ['impress', 'pptx'], ['slideshow', 'pptx']];
const selectedCase = process.argv[6];
assert(!selectedCase || fixtures.some(([kind]) => kind === selectedCase), 'Unknown Graphite fixture case');
for (const [kind, ext] of fixtures.filter(([kind]) => !selectedCase || kind === selectedCase)) {
    const dir = out + '/' + kind;
    await mkdir(dir);
    await mkdir(dir + '/profile');
    if (kind === 'slideshow')
        await writeFile(dir + '/input.' + ext, slideshowFixture());
    else if (kind === 'writer')
        await writeFile(dir + '/input.' + ext, graphiteWriterFixture());
    else
        await copyFile(root + '/test/fixtures/color-blocks.' + ext, dir + '/input.' + ext);
    const sourceBytes = await readFile(dir + '/input.' + ext);
    const frames = [], events = [], held = new Map(), frameObservations = [];
    const streamFrames = [];
    let streaming = false, latestStream;
    let pauseOnIntermediate = false, pauseRequest;
    let transport, receiver, reference, callbackFailure, windowTimer;
    const windowSamples = [];
    const observeWindows = () => {
        if (!visibleWindowCount) return;
        try {
            const count = visibleWindowCount(transport.processId);
            windowSamples.push(count);
            assert.equal(count, 0, 'Headless Office renderer displayed a native window');
        } catch (error) { callbackFailure ??= error; }
    };
    const recordResult = error => writeFile(dir + '/result.json', JSON.stringify({ kind, passed: !error,
        engineSha256, backend, cases: cases.filter(value => value.kind === kind), error: error?.message }, null, 2) + '\n');
    const finishDiagnostics = observeGraphiteOutput(process.stderr, backend);
    const program = resolve(runtime, manifest.engine.programDirectory);
    await verifyGraphiteCase(async () => {
        transport = new EditorTransport(resolve(runtime, manifest.engine.executable), ['--operation', 'edit', '--render-backend', backend, '--graphite-cache-bytes', '134217728', '--program-directory', program, '--input-bytes', String(sourceBytes.byteLength), '--input-format', ext, '--scratch-directory', dir, '--profile-directory', dir + '/profile', '--writable', 'true', '--max-output-bytes', '67108864', '--max-image-resolution', '4096'], { ...nativeEnvironment(dir + '/profile', program), OFFICE_GRAPHITE_DIAGNOSTICS: '1' }, 30000, 4096 * 4096 * 4, new AbortController().signal, 128 * 1024 * 1024, sourceBytes);
        if (visibleWindowCount) windowTimer = setInterval(observeWindows, 25);
        transport.onEvent(event => events.push(event));
        const ready = (await transport.opened()).control;
        observeWindows();
        if (callbackFailure) throw callbackFailure;
        assert.equal(ready.renderBackend, backend);
        receiver = createReceiver({ budget, maxFrames: 2, maxBytes, displayAdapter, readbackTimeoutMs: 10000 }, event => { if (event.type === 'frame') {
            frameObservations.push({ frameId: event.frameId, deliveryId: event.deliveryId,
                adapterId: event.adapterId, presentationAdapterId: event.presentationAdapterId, displayAdapter, transport: event.transport });
            try {
                assert.equal(event.transport, 'shared-texture', `Producer ${event.adapterId}; display ${displayAdapter}`);
                const receivedAtMs = performance.now();
                const pixels = inspect(event.handle, event.width, event.height);
                if (streaming) {
                    latestStream = { event, pixels };
                    const offset = (Math.floor(event.height / 4) * event.width + Math.floor(event.width / 2)) * 4;
                    const pixel = [...pixels.subarray(offset, offset + 4)];
                    streamFrames.push({ frameId: event.frameId, deliveryId: event.deliveryId, receivedAtMs, readbackMs: performance.now() - receivedAtMs,
                        pixel, metadata: JSON.parse(event.metadata) });
                    if (pauseOnIntermediate && pixel[2] >= 60 && pixel[2] <= 200) {
                        pauseOnIntermediate = false;
                        pauseRequest = transport.request({ op: 'presentation', action: 'pause', paused: true })
                            .catch(error => { callbackFailure ??= error; });
                    }
                    receiver.release(event.deliveryId);
                } else {
                    frames.push({ event, pixels });
                    held.set(event.deliveryId, { event, hash: digest(pixels) });
                }
            }
            catch (error) {
                callbackFailure ??= error;
                receiver.release(event.deliveryId);
            }
        }
        else
            events.push(event); });
        await transport.request({ op: 'attachSurfaceTransport', tx: receiver.tx, timeoutMs: 5000 });
        // The engine reply and receiver callback arrive on independent IPC queues.
        const connectDeadline = Date.now() + 10000;
        while (!events.some(e => e.type === 'connected')) {
            if (Date.now() > connectDeadline) throw new Error('receiver connection deadline');
            await new Promise(r => setTimeout(r, 10));
        }
        const connected = events.find(e => e.type === 'connected');
        assert.equal(connected?.pid, transport.processId);
        receiver.send(connected.connectionId, JSON.stringify({ type: 'viewport', requestId: 'viewport', viewport: { version: 1, width: 960, height: 640, deviceScaleFactor: 1, visible: true } }));
        const deadline = Date.now() + 10000;
        while (!events.some(e => e.type === 'message' && JSON.parse(e.text).type === 'viewport-applied')) {
            if (Date.now() > deadline)
                throw new Error('viewport deadline');
            await new Promise(r => setTimeout(r, 10));
        }
        if (kind === 'slideshow') {
            let sequence = 0;
            const frame = async () => {
                for (const [id, entry] of held) {
                    assert.equal(digest(inspect(entry.event.handle, entry.event.width, entry.event.height)), entry.hash);
                    receiver.release(id);
                    held.delete(id);
                }
                const requestId = 'slide-' + (++sequence);
                await transport.request({ op: 'presentationSurface', surface: { requestId, generation: 1 } });
                const until = Date.now() + 10000;
                while (!frames.length || JSON.parse(frames.at(-1).event.metadata).requestId !== requestId) {
                    if (Date.now() > until)
                        throw new Error('slideshow frame deadline');
                    await new Promise(r => setTimeout(r, 5));
                }
                const current = frames.at(-1), { width, height } = current.event;
                const offset = (Math.floor(height / 4) * width + Math.floor(width / 2)) * 4;
                return { width, height, pixel: [...current.pixels.subarray(offset, offset + 4)], pixels: current.pixels };
            };
            await transport.request({ op: 'presentation', action: 'start', part: 0, pixelWidth: 640, pixelHeight: 360 });
            const before = await frame();
            assert(before.pixel.slice(0, 3).every(channel => channel > 240));
            await transport.request({ op: 'presentation', action: 'next' });
            let middle;
            const until = Date.now() + 5000;
            do {
                const next = await frame();
                if (next.pixel[2] >= 60 && next.pixel[2] <= 200) {
                    middle = next;
                    break;
                }
                await new Promise(r => setTimeout(r, 10));
            } while (Date.now() < until);
            assert(middle, 'Shared Graphite slideshow must render intermediate fade pixels');
            await transport.request({ op: 'presentation', action: 'pause', paused: true });
            const paused = await frame();
            await transport.request({ op: 'presentation', action: 'resize', pixelWidth: 1280, pixelHeight: 720 });
            const resized = await frame();
            assert(Math.abs(paused.pixel[2] - resized.pixel[2]) <= 8 && resized.pixel[0] > 240, 'Paused animation survives direct target resize');
            await writeFile(dir + '/paused-resized.bgra', resized.pixels);
            await transport.request({ op: 'presentation', action: 'pause', paused: false });
            await transport.request({ op: 'presentation', action: 'resize', pixelWidth: 960, pixelHeight: 540 });
            const resumedUntil = Date.now() + 5000;
            let endpoint;
            do {
                endpoint = await frame();
                if (endpoint.pixel[2] < 20)
                    break;
                await new Promise(r => setTimeout(r, 10));
            } while (Date.now() < resumedUntil);
            assert(endpoint.pixel[2] < 20 && endpoint.pixel[0] > 240, 'Fade reaches blue endpoint');
            for (const [id] of held) receiver.release(id);
            held.clear();
            streaming = true;
            const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
            const waitUntil = async (condition, label) => {
                const deadline = performance.now() + 5000;
                while (!condition()) {
                    if (callbackFailure) throw callbackFailure;
                    assert(performance.now() < deadline, label);
                    await wait(5);
                }
            };
            const idle = async label => {
                await wait(200);
                const before = streamFrames.length, started = performance.now();
                await wait(10000);
                assert.equal(streamFrames.length, before, label + ' must not publish while static');
                return { label, elapsedMs: performance.now() - started, publishedFrames: streamFrames.length - before };
            };
            const currentPixel = () => {
                const { width, height } = latestStream.event;
                const offset = (Math.floor(height / 4) * width + Math.floor(width / 2)) * 4;
                return [...latestStream.pixels.subarray(offset, offset + 4)];
            };
            const stream = enabled => transport.request({ op: 'presentation', action: 'stream', enabled, requestId: 'idle-stream', generation: 1, frameRate: 60 });
            await transport.request({ op: 'presentation', action: 'goto', part: 0 });
            await stream(true);
            await waitUntil(() => latestStream, 'Stream must publish its first static frame');
            assert(currentPixel().slice(0, 3).every(channel => channel > 240));
            const idleIntervals = [await idle('before-click')];
            const inputAt = performance.now(), initialCount = streamFrames.length;
            pauseOnIntermediate = true;
            await transport.request({ op: 'presentation', action: 'next' });
            await waitUntil(() => streamFrames.length > initialCount, 'Input must wake the stream');
            const firstInputFrameMs = streamFrames[initialCount].receivedAtMs - inputAt;
            await waitUntil(() => pauseRequest, 'Stream must include intermediate animation pixels');
            await pauseRequest;
            if (callbackFailure) throw callbackFailure;
            assert(streamFrames.slice(initialCount).some(frame => frame.pixel[2] >= 60 && frame.pixel[2] <= 200));
            // Command replies and texture delivery use separate channels; an ordered
            // explicit frame drains animation frames submitted before the pause.
            await transport.request({ op: 'presentationSurface', surface: { requestId: 'paused-barrier', generation: 1 } });
            await waitUntil(() => streamFrames.some(frame => frame.metadata.requestId === 'paused-barrier'), 'Paused snapshot must pass the ordered frame stream');
            const pausedStreamPixel = currentPixel();
            assert(pausedStreamPixel[2] > 20 && pausedStreamPixel[2] < 235, 'Stream pause must retain an intermediate animation state');
            idleIntervals.push(await idle('paused'));
            assert.deepEqual(currentPixel(), pausedStreamPixel, 'Paused stream pixels must remain unchanged');
            const resumeCount = streamFrames.length;
            await transport.request({ op: 'presentation', action: 'pause', paused: false });
            await waitUntil(() => streamFrames.length > resumeCount && currentPixel()[2] < 20 && currentPixel()[0] > 240, 'Stream must publish its final animation frame');
            idleIntervals.push(await idle('animation-complete'));
            assert.deepEqual(currentPixel(), [255, 0, 0, 255], 'The retained final frame must contain the exact blue endpoint');
            await stream(false);
            const restartCount = streamFrames.length;
            await stream(true);
            await waitUntil(() => streamFrames.length > restartCount, 'Restarting a static stream must force its first frame');
            await stream(false);
            const explicitCount = frames.length;
            streaming = false;
            await frame();
            await frame();
            assert.equal(frames.length, explicitCount + 2, 'Explicit frame requests remain unconditional after streaming');
            for (const [id] of held) receiver.release(id);
            held.clear();
            await transport.request({ op: 'presentation', action: 'goto', part: 0 });
            for (const requestId of ['held-first', 'held-second']) {
                await transport.request({ op: 'presentationSurface', surface: { requestId, generation: 1 } });
                await waitUntil(() => [...held.values()].some(frame => JSON.parse(frame.event.metadata).requestId === requestId), 'Retained frame must arrive');
            }
            assert.equal(held.size, 2);
            await stream(true);
            await transport.request({ op: 'presentation', action: 'next' });
            await wait(1800);
            const retained = [...held.values()];
            for (const { event, hash } of retained)
                assert.equal(digest(inspect(event.handle, event.width, event.height)), hash, 'Retained image must remain unchanged while animation advances');
            latestStream = undefined;
            streaming = true;
            for (const [id] of held) receiver.release(id);
            held.clear();
            await waitUntil(() => latestStream && currentPixel()[2] < 20 && currentPixel()[0] > 240, 'Releasing retained frames must deliver the pending final animation state');
            assert.deepEqual(currentPixel(), [255, 0, 0, 255]);
            await stream(false);
            await transport.request({ op: 'presentation', action: 'stop' });
            cases.push({ kind, case: 'direct-fade-pause-resize-resume', frames: sequence, before: before.pixel, middle: middle.pixel, paused: paused.pixel, resized: resized.pixel, endpoint: endpoint.pixel, passed: true });
            cases.push({ kind, case: 'stream-idle-final-frame-restart', idleIntervals, firstInputFrameMs, pausedStreamPixel, retainedFrameCount: retained.length, streamFrames, passed: true });
            console.log(kind, 'passed');
            return;
        }
        await mkdir(dir + '/raster-profile');
        await copyFile(dir + '/input.' + ext, dir + '/raster-input.' + ext);
        reference = new EditorTransport(resolve(runtime, manifest.engine.executable), ['--operation', 'edit', '--render-backend', 'raster', '--program-directory', program, '--input-path', dir + '/raster-input.' + ext, '--scratch-directory', dir, '--profile-directory', dir + '/raster-profile', '--writable', 'true', '--max-output-bytes', '67108864', '--max-image-resolution', '4096'], nativeEnvironment(dir + '/raster-profile', program), 30000, 4096 * 4096 * 4, new AbortController().signal, 128 * 1024 * 1024);
        const rasterGeometry = (await reference.opened()).control;
        cases.push({ kind, case: 'independent-raster-geometry', ...compareReferenceGeometry(ready, rasterGeometry, backend) });
        const w = Math.min(ready.width, 14400), h = Math.min(ready.height, 9600);
        for (const [n, x, y, pw, ph] of [['full', 0, 0, 960, 640], ['offset', 300, 240, 640, 480], ['dpr2', 0, 0, 1920, 1280]]) {
            for (const [id, entry] of held) {
                assert.equal(digest(inspect(entry.event.handle, entry.event.width, entry.event.height)), entry.hash);
                receiver.release(id);
                held.delete(id);
            }
            const request = { x, y, width: w, height: h, pixelWidth: pw, pixelHeight: ph };
            await transport.request({ op: 'viewport', x, y, width: w, height: h, pixelSize: pw, twipSize: w });
            const start = performance.now();
            await transport.request({ ...request, op: 'paintSurface', surface: { requestId: n, generation: 1 } });
            const deadline = Date.now() + 10000;
            while (frames.length === 0 || JSON.parse(frames.at(-1).event.metadata).requestId !== n) {
                if (Date.now() > deadline)
                    throw new Error('frame deadline');
                await new Promise(r => setTimeout(r, 5));
            }
            const frame = frames.at(-1);
            const cpu = await transport.request({ ...request, op: 'paint' });
            const rgba = Buffer.from(cpu.pixels);
            for (let i = 0; i < rgba.length; i += 4)
                [rgba[i], rgba[i + 2]] = [rgba[i + 2], rgba[i]];
            await reference.request({ op: 'viewport', x, y, width: w, height: h, pixelSize: pw, twipSize: w });
            const raster = Buffer.from((await reference.request({ ...request, op: 'paint' })).pixels);
            for (let i = 0; i < raster.length; i += 4)
                [raster[i], raster[i + 2]] = [raster[i + 2], raster[i]];
            let differentPixels = 0, absoluteDifference = 0, maxDifference = 0;
            for (let i = 0; i < raster.length; i += 4) {
                let different = false;
                for (let c = 0; c < 4; c++) {
                    const delta = Math.abs(raster[i + c] - frame.pixels[i + c]);
                    absoluteDifference += delta;
                    maxDifference = Math.max(delta, maxDifference);
                    different ||= delta !== 0;
                }
                differentPixels += Number(different);
            }
            await writeFile(dir + '/' + n + '-raster.bgra', raster);
            const comparison = { differentPixels, meanAbsoluteChannelDifference: absoluteDifference / raster.length, maxDifference };
            if (kind === 'writer' && n === 'full') {
                let opaque = 0, translucent = 0;
                for (let i = 0; i < frame.pixels.length; i += 4) {
                    const [b, g, r, a] = frame.pixels.subarray(i, i + 4);
                    if (g > r + 40 && g > b + 40 && a === 255) {
                        if (r < 10 && b < 10)
                            opaque++;
                        if (r > 100 && b > 100)
                            translucent++;
                    }
                }
                assert(opaque > 1000 && translucent > 1000, 'Opaque and alpha-blended bitmap checks must both be visible');
                cases.push({ kind, case: 'translucent-bitmap', opaquePixels: opaque, translucentPixels: translucent });
            }
            await writeFile(dir + '/' + n + '.bgra', frame.pixels);
            await writeFile(dir + '/' + n + '-cpu.bgra', rgba);
            const sharedComparison = compareSharedPixels(frame.pixels, rgba, backend);
            cases.push({ kind, case: n, frameId: frame.event.frameId, width: pw, height: ph, elapsedMs: performance.now() - start, sharedPaintTileExact: sharedComparison.byteExact, backend, sharedComparison, rasterComparison: comparison });
        }
        for (const [name, edge, twips] of [['mosaic', 512, 7680], ['mosaic-dpr2', 1024, 7680], ['mosaic-zoom', 1024, 6144]]) {
            await transport.request({ op: 'viewport', x: 0, y: 0, width: twips * 2, height: twips * 2, pixelSize: edge, twipSize: twips });
            let serial = 0;
            const { whole, mosaic } = await renderTileMosaic(async geometry => {
                for (const [id] of held) receiver.release(id);
                held.clear();
                const requestId = `${name}-${++serial}`;
                await transport.request({ op: 'paintSurface', ...geometry, surface: { requestId, generation: 1 } });
                const deadline = Date.now() + 10000;
                while (!frames.length || JSON.parse(frames.at(-1).event.metadata).requestId !== requestId) {
                    if (callbackFailure) throw callbackFailure;
                    if (Date.now() > deadline) throw new Error('Tile mosaic frame deadline');
                    await new Promise(resolve => setTimeout(resolve, 5));
                }
                return frames.at(-1).pixels;
            }, edge, twips);
            await writeFile(`${dir}/${name}-whole.bgra`, whole);
            await writeFile(`${dir}/${name}-tiles.bgra`, mosaic);
            cases.push({ kind, case: name, width: edge * 2, height: edge * 2, ...compareTileMosaic(mosaic, whole), passed: true });
        }
        await reference.close();
        reference = undefined;
        const marker = `${backend} shared edit 123`;
        if (kind === 'writer') {
            await transport.request({ op: 'command', command: '.uno:SelectAll' });
            const selected = (await transport.request({ op: 'selection', mime: 'text/plain;charset=utf-8' })).control.text;
            assert(selected.includes('RED'));
            assert(events.some(event => event.kind === 'callback' && event.type === 2 && event.payload));
            await transport.request({ op: 'command', command: '.uno:GoToEndOfDoc' });
            await transport.request({ op: 'paste', mime: 'text/plain;charset=utf-8', text: marker });
        }
        else if (kind === 'calc') {
            await transport.request({ op: 'command', command: '.uno:GoToCell', arguments: JSON.stringify({ ToPoint: { type: 'string', value: 'A1:B4' } }) });
            const selected = (await transport.request({ op: 'selection', mime: 'text/plain;charset=utf-8' })).control.text;
            assert(selected.includes('RED'));
            assert(events.some(event => event.kind === 'callback' && [2, 42].includes(event.type) && event.payload));
            await transport.request({ op: 'command', command: '.uno:GoToCell', arguments: JSON.stringify({ ToPoint: { type: 'string', value: 'A10' } }) });
            await transport.request({ op: 'paste', mime: 'text/plain;charset=utf-8', text: marker });
        }
        else {
            for (const type of [0, 1])
                await transport.request({ op: 'mouse', type, x: 1500, y: 1500, count: 1, buttons: 1, modifiers: 0 });
            assert(events.some(event => event.kind === 'callback' && event.type === 6 && event.payload.includes('handles')));
            const active = (await transport.request({ op: 'info' })).control;
            const selected = events.filter(event => event.kind === 'callback' && event.type === 6).at(-1).payload;
            const eventCount = events.length;
            for (const id of held.keys()) receiver.release(id);
            held.clear();
            await transport.request({ op: 'paintSurface', part: 0, x: 0, y: 0, width: w, height: h,
                pixelWidth: 640, pixelHeight: 480, surface: { requestId: 'background-slide', generation: 1 } });
            const deadline = Date.now() + 10000;
            while (!frames.some(frame => JSON.parse(frame.event.metadata).requestId === 'background-slide')) {
                if (Date.now() > deadline) throw new Error('Background shared frame deadline');
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            assert.equal((await transport.request({ op: 'info' })).control.part, active.part);
            for (const event of events.slice(eventCount).filter(event => event.kind === 'callback' && event.type === 6))
                assert.equal(event.payload, selected, 'Background shared painting changed the active selection');
            cases.push({ kind, case: 'background-shared-selection', passed: true });
            await transport.request({ op: 'command', command: '.uno:DuplicatePage' });
        }
        const edited = (await transport.request({ op: 'info' })).control;
        assert(edited.revision > 0);
        await transport.request({ op: 'save', path: dir + '/saved.' + ext, url: pathToFileURL(dir + '/saved.' + ext).href, format: ext });
        assert((await readFile(dir + '/saved.' + ext)).length > 0);
        const reopenedProfile = dir + '/reopened-profile';
        await mkdir(reopenedProfile);
        const reopened = new EditorTransport(resolve(runtime, manifest.engine.executable), ['--operation', 'edit', '--render-backend', 'raster', '--program-directory', program, '--input-path', dir + '/saved.' + ext, '--scratch-directory', dir, '--profile-directory', reopenedProfile, '--writable', 'true', '--max-output-bytes', '67108864', '--max-image-resolution', '4096'], nativeEnvironment(reopenedProfile, program), 30000, 4096 * 4096 * 4, new AbortController().signal, 128 * 1024 * 1024);
        try {
            const geometry = (await reopened.opened()).control;
            if (kind === 'impress')
                assert.equal(geometry.parts.length, ready.parts.length + 1);
            else {
                await reopened.request({ op: 'command', command: kind === 'writer' ? '.uno:SelectAll' : '.uno:GoToCell', ...(kind === 'calc' ? { arguments: JSON.stringify({ ToPoint: { type: 'string', value: 'A10' } }) } : {}) });
                if (kind === 'writer')
                    for (let repeat = 0; repeat < 2; repeat++)
                        await reopened.request({ op: 'command', command: '.uno:SelectAll' });
                const selected = (await reopened.request({ op: 'selection', mime: 'text/plain;charset=utf-8' })).control.text;
                assert(selected.includes(marker), 'Raster replacement must reopen the latest edited snapshot');
            }
        }
        finally {
            await reopened.close();
        }
        cases.push({ kind, case: 'selection-edit-save-reopen', revision: edited.revision, passed: true });
        await writeFile(dir + '/events.json', JSON.stringify(events, null, 2));
        console.log(kind, 'passed');
    }, async () => {
        clearInterval(windowTimer);
        if (receiver) {
            for (const [id] of held)
                receiver.release(id);
            await receiver.close();
        }
        await reference?.close();
        await transport?.close();
        await writeFile(dir + '/frame-observations.json', JSON.stringify({ frames: frameObservations, streamFrames, windowSamples, callbackFailure: callbackFailure?.message }, null, 2) + '\n');
        const samples = finishDiagnostics();
        await writeFile(dir + '/output-diagnostics.json', JSON.stringify(samples, null, 2) + '\n');
        if (backend === 'ganesh') assertGaneshOutput(samples);
        else assertDirectGraphiteOutput(samples);
        outputDiagnostics.push({ kind, samples });
        if (callbackFailure) throw callbackFailure;
        if (visibleWindowCount) cases.push({ kind, case: 'headless-native-windows', samples: windowSamples.length, maxVisibleWindows: Math.max(...windowSamples), passed: true });
    }).then(() => recordResult(), async error => { await recordResult(error); throw error; });
}
await writeFile(out + '/results.json', JSON.stringify({ platform: manifest.platform, backend, engineSha256, qualification: manifest.qualification ?? 'staged engine package', cases, outputDiagnostics }, null, 2) + '\n');
console.log(out);
