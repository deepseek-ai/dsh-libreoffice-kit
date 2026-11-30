import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { spawn, type SpawnOptions } from 'node:child_process'
import { renderImagesWithNative } from '../src/native-image-renderer.ts'
import { ConversionError } from '../src/errors.ts'
import { resolveImageRender } from '../src/image-operations.ts'
import { resolveOptions } from '../src/options.ts'
import { encodePng } from '../src/png.ts'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn((file: string, args: readonly string[], options: SpawnOptions) =>
    actual.spawn(process.execPath, [file, ...args], options)) }
})

const roots: string[] = []
afterEach(async () => { vi.clearAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

it.each(['text', 'pdf', 'spreadsheet'] as const)('renders a native %s tile after the binary stdin prefix', async documentType => {
  const root = await mkdtemp(join(tmpdir(), 'libreoffice-native-images-'))
  roots.push(root)
  const inputPath = join(root, documentType === 'pdf' ? 'input.pdf' : documentType === 'spreadsheet' ? 'input.xlsx' : 'input.docx')
  const outputDir = join(root, 'images')
  const scratch = join(root, 'scratch')
  const profile = join(root, 'profile')
  await writeFile(inputPath, documentType === 'pdf' ? '%PDF-1.7 fixture' : 'office fixture')
  await Promise.all([mkdir(outputDir), mkdir(scratch)])
  const helper = join(root, 'helper.cjs')
  await writeFile(helper, `
const fs = require('node:fs')
const readline = require('node:readline')
const pathApi = require('node:path')
const args = process.argv.slice(2)
const value = name => args[args.indexOf(name) + 1]
const pdf = value('--input-format') === 'pdf'
const stream = new (require('node:stream').PassThrough)()
let remaining = Number(value('--input-bytes'))
process.stdin.on('data', chunk => {
  const length = Math.min(remaining, chunk.length)
  remaining -= length
  if (chunk.length > length) stream.write(chunk.subarray(length))
})
process.stdin.on('end', () => stream.end())
fs.writeFileSync(pathApi.join(value('--scratch-directory'), 'environment.json'), JSON.stringify({
  printers: process.env.SAL_DISABLE_PRINTERLIST,
  defaultPrinter: process.env.SAL_DISABLE_DEFAULTPRINTER,
}))
console.log(JSON.stringify(pdf
  ? { ok: true, kind: 'ready', documentType: 'pdf', tileMode: 0, pages: [{ width: 150, height: 150 }] }
  : ${documentType === 'spreadsheet' ? JSON.stringify({ ok: true, kind: 'ready', documentType, tileMode: 0, sheets: [{ part: 0,
    info: JSON.stringify({ name: 'RTL', visible: 1, rtllayout: 1, lastcolumn: 0, lastrow: 0 }),
    geometry: JSON.stringify({ columns: { sizes: '150:16383', hidden: '0:16383', filtered: '0:16383' }, rows: { sizes: '150:1048575', hidden: '0:1048575', filtered: '0:1048575' } }) }] })
    : "{ ok: true, kind: 'ready', documentType: 'text', tileMode: 0, writerRectangles: '0,0,150,150' }"}))
readline.createInterface({ input: stream }).on('line', line => {
  if (line === 'DONE') { console.log(JSON.stringify({ ok: true, kind: 'done' })); process.exit(0) }
  const [, index, , width, height] = line.split(' ').map(Number)
  const path = pathApi.join(value('--scratch-directory'), 'tile-' + index + '.rgba')
  fs.writeFileSync(path, Buffer.from(Array.from({length:width * height * 4}, (_,i) => [Math.floor(i/4)%width,10,200,255][i%4])))
  console.log(JSON.stringify({ ok: true, kind: 'paint', index, path, width, height }))
})
`, { mode: 0o700 })
  const operation = resolveImageRender({ inputPath, outputDir, dpi: 96 })
  const result = await renderImagesWithNative({
    engine: { backend: 'native', root, programDirectory: root, executable: helper },
    options: resolveOptions({ fontDirectories: [] }), source: await readFile(inputPath),
    scratch, profile, fonts: [], substitutions: [], missingFonts: [], operation,
    signal: new AbortController().signal,
  })
  expect(result).toMatchObject({ backend: 'native', rasterEngine: documentType === 'pdf' ? 'pdfium' : 'libreoffice',
    pageCount: 1, images: [{ index: 1, width: 10, height: 10 }] })
  expect((await readFile(result.images[0]!.path)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  expect(JSON.parse(await readFile(join(scratch, 'environment.json'), 'utf8')))
    .toEqual({ printers: '1', defaultPrinter: '1' })
  const expected = Uint8Array.from({ length: 400 }, (_, i) => [documentType === 'spreadsheet' ? 9 - Math.floor(i / 4) % 10 : Math.floor(i / 4) % 10, 10, 200, 255][i % 4]!)
  expect(await readFile(result.images[0]!.path)).toEqual(Buffer.from(encodePng(10, 10, expected)))
})


it.each(['before-ready', 'before-paint', 'spawn-error'] as const)('rejects %s failures after the helper closes', async stage => {
  const root = await mkdtemp(join(tmpdir(), 'libreoffice-native-exit-'))
  roots.push(root)
  const inputPath = join(root, 'input.docx')
  const outputDir = join(root, 'images')
  const scratch = join(root, 'scratch')
  const profile = join(root, 'profile')
  await Promise.all([mkdir(outputDir), mkdir(scratch)])
  const helper = join(root, 'helper.cjs')
  await writeFile(helper, stage === 'before-paint' ? `
console.log(JSON.stringify({ ok: true, kind: 'ready', documentType: 'text', tileMode: 0, writerRectangles: '0,0,150,150' }))
require('node:readline').createInterface({ input: process.stdin }).once('line', () => {
  process.stderr.write('fixture renderer exited during paint')
  process.exitCode = 17
  process.stdin.destroy()
})
` : "process.stderr.write('fixture renderer exited during initialization'); process.exitCode = 17;")
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  let closed = false
  vi.mocked(spawn).mockImplementationOnce((file, args, options) => {
    const child = stage === 'spawn-error' ? actual.spawn(join(root, 'absent-executable'), [], options)
      : actual.spawn(process.execPath, [file, ...args], options)
    child.once('close', () => { closed = true })
    return child
  })
  const operation = renderImagesWithNative({
    engine: { backend: 'native', root, programDirectory: root, executable: helper },
    options: resolveOptions({ fontDirectories: [] }), source: new Uint8Array(),
    scratch, profile, fonts: [], substitutions: [], missingFonts: [],
    operation: resolveImageRender({ inputPath, outputDir, dpi: 96 }), signal: new AbortController().signal,
  })
  if (stage === 'spawn-error') await expect(operation).rejects.toMatchObject({ code: 'ENOENT' })
  else await expect(operation).rejects.toThrow(/exited 17 before responding.*fixture renderer exited/)
  expect(closed).toBe(true)
})

it.each([['only the error', undefined], ['trailing output', 'trailing diagnostics']] as const)(
  'rejects an error response that arrives after the helper exit with %s', async (_case, trailing) => {
    const root = await mkdtemp(join(tmpdir(), 'libreoffice-native-late-error-'))
    roots.push(root)
    const outputDir = join(root, 'images')
    const scratch = join(root, 'scratch')
    const signal = join(root, 'respond')
    await Promise.all([mkdir(outputDir), mkdir(scratch)])
    const fixture = fileURLToPath(new URL('./native-late-response.mjs', import.meta.url))
    const response = JSON.stringify({ ok: false, code: 'invalid-document', error: 'PDFium could not open the PDF' })
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => {
      const child = actual.spawn(process.execPath, [fixture, 'exit', signal, response, ...(trailing === undefined ? [] : [trailing])], options)
      // Release the error response only after the owner has observed the helper exit, as a fast native exit does.
      child.once('exit', () => writeFileSync(signal, ''))
      return child
    })
    const operation = renderImagesWithNative({
      engine: { backend: 'native', root, programDirectory: root, executable: fixture },
      options: resolveOptions({ fontDirectories: [] }), source: new Uint8Array(),
      scratch, profile: join(root, 'profile'), fonts: [], substitutions: [], missingFonts: [],
      operation: resolveImageRender({ inputPath: join(root, 'broken.pdf'), outputDir, dpi: 96 }), signal: new AbortController().signal,
    })
    await expect(operation).rejects.toBeInstanceOf(ConversionError)
    await expect(operation).rejects.toMatchObject({ code: 'invalid-document', message: 'LibreOffice native rendering failed: PDFium could not open the PDF' })
  })
