/** Isolate Chromium's rAF cadence without loading native-render or a preload. */
import { app, BrowserWindow, screen, powerMonitor, contentTracing } from 'electron'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout } from 'node:timers/promises'
import path from 'node:path'
if (app.isReady()) throw new Error('Idle diagnostic module loaded after Electron readiness')
const [mode, output] = process.argv.slice(2)
const configuration = process.argv[7] ? JSON.parse(await readFile(process.argv[7], 'utf8')) : {}
const userData = await mkdtemp(path.join(path.dirname(output), `${mode}-profile-`))
await mkdir(path.join(userData, 'session'), { recursive: true })
app.setPath('userData', userData)
app.setPath('sessionData', path.join(userData, 'session'))
app.commandLine.appendSwitch(mode === 'low' ? 'force_low_power_gpu' : 'force_high_performance_gpu')
if (app.isReady()) throw new Error('Idle profile and GPU setup missed Electron readiness')
void app.whenReady().then(async () => {
const displays = screen.getAllDisplays()
const display = configuration.displayId === undefined ? screen.getPrimaryDisplay() : displays.find(value => value.id === configuration.displayId)
if (!display) throw new Error('Requested diagnostic display is unavailable')
const window = new BrowserWindow({ x: display.workArea.x, y: display.workArea.y, width: Math.min(1280, display.workArea.width), height: Math.min(800, display.workArea.height), fullscreen: configuration.fullscreen === true, show: true, webPreferences: { sandbox: true, backgroundThrottling: false } })
const report = { mode, configuration, userData, preReadySetup: true, errors: [], cases: [], displays, selectedDisplay: display.id, battery: powerMonitor.isOnBatteryPower(), topologyChanges: [] }
for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, () => report.topologyChanges.push({ event, at: Date.now(), displays: screen.getAllDisplays() }))
let captureChild, captureClosed
try {
  await window.loadURL('data:text/html,<title>Blank rAF diagnostic</title><body style="background:%23070b13"></body>')
  report.gpu = await app.getGPUInfo('complete')
  const deadline = Date.now() + 10000
  while (!app.getAppMetrics().some(value => value.type === 'GPU')) { if (Date.now() >= deadline) throw new Error('GPU process did not become observable'); await setTimeout(20) }
  const { getDisplayTiming } = createRequire(import.meta.url)(process.argv[6])
  report.dwm = JSON.parse(getDisplayTiming())
  await writeFile(`${output}.pids.json`, JSON.stringify(app.getAppMetrics().map(({ pid, type }) => ({ pid, type }))))
  if (configuration.trace) await contentTracing.startRecording({ included_categories: ['benchmark', 'cc', 'viz', 'gpu', 'toplevel', 'disabled-by-default-viz.debug'], included_process_ids: app.getAppMetrics().map(value => value.pid), trace_buffer_size_in_kb: 65536 })
  report.idleRaf = await window.webContents.executeJavaScript(`new Promise(resolve => { const stamps = [], actual = [], start = performance.now(); const frame = t => { stamps.push(t); actual.push(performance.now()); if (performance.now() - start >= ${configuration.durationMs ?? 5000}) resolve({ timestamps: stamps, actual, startedMs: start, visibility: document.visibilityState, focused: document.hasFocus() }); else requestAnimationFrame(frame) }; requestAnimationFrame(frame) })`)
  let capture
  if (configuration.presentMon) {
    const gpuPid = app.getAppMetrics().find(value => value.type === 'GPU').pid
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/KEY|SECRET|TOKEN|PASSWORD/i.test(name)))
    const child = captureChild = spawn(process.argv[5], [configuration.presentMon, String(gpuPid), `${output}.presentmon.csv`, '20'], { env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', value => { stdout += value }); child.stderr.on('data', value => { stderr += value })
    captureClosed = once(child, 'close').then(([code]) => ({ code, stdout, stderr, gpuPid }), error => ({ code: -1, error: error.message, gpuPid }))
    capture = captureClosed
  }
  if (configuration.animated) report.animatedRaf = await window.webContents.executeJavaScript(`new Promise(resolve => { const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64; document.body.append(canvas); const context = canvas.getContext('2d'); const stamps = [], actual = [], start = performance.now(); const frame = t => { stamps.push(t); actual.push(performance.now()); context.fillStyle = stamps.length % 2 ? 'red' : 'blue'; context.fillRect(0,0,64,64); if (performance.now() - start >= ${configuration.animationDurationMs ?? configuration.durationMs ?? 5000}) resolve({ timestamps: stamps, actual, startedMs: start }); else requestAnimationFrame(frame) }; requestAnimationFrame(frame) })`)
  for (const key of ['idleRaf', 'animatedRaf']) if (report[key]) {
    const value = report[key], stamps = value.timestamps
    value.firstCallbackDelayMs = stamps[0] - value.startedMs
    value.callbackSpanMs = stamps.at(-1) - stamps[0]
    value.callbackFps = (stamps.length - 1) * 1000 / value.callbackSpanMs
  }
  report.metrics = app.getAppMetrics()
  report.window = { bounds: window.getBounds(), contentBounds: window.getContentBounds(), fullscreen: window.isFullScreen() }
  report.geometry = await window.webContents.executeJavaScript('({viewportCss:{width:innerWidth,height:innerHeight},devicePixelRatio,compositionPixels:{width:innerWidth*devicePixelRatio,height:innerHeight*devicePixelRatio}})')
  if (configuration.fullscreen && (!report.window.fullscreen || report.window.contentBounds.width !== display.bounds.width || report.window.contentBounds.height !== display.bounds.height)) throw new Error('Idle window did not fill the selected display')
  if (capture) { report.presentMon = await capture; captureChild = undefined }
  if (configuration.trace) report.trace = await contentTracing.stopRecording(`${output}.trace.json`)
} catch (error) { report.errors.push(error.message) }
finally {
  if (captureChild) { captureChild.kill(); await captureClosed }
  const closed = once(window, 'closed'); window.destroy(); await closed; report.completed = true; await writeFile(output, JSON.stringify(report, null, 2)); app.exit(report.errors.length ? 1 : 0) }
}).catch(async error => { await writeFile(output, JSON.stringify({ completed: true, errors: [error.stack ?? String(error)] })); app.exit(1) })
