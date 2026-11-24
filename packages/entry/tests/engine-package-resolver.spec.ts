/** Every public entry point that resolves an engine uses the caller's engine package resolver. */
import { expect, it, vi } from 'vitest'
import { ConversionError, createConverter, createConverterFactory, discoverRuntime } from '../src/index.ts'
import type { EnginePackageResolver } from '../src/index.ts'
import { openDocument } from '../src/editor.ts'
import { ENGINE_VERSIONS, platformTarget } from '../src/engine.ts'
import { documentFixture } from './document-fixture.ts'

const sentinel = new Error('resolver sentinel')
const rejecting = () => vi.fn((_name: string): string => { throw sentinel })
const WASM = '@deepseek-ai/libreoffice-kit-wasm'
const target = platformTarget()
/** Packages this host asks for, in order, when the native one reports absence. */
const fallbackNames = target === undefined ? [WASM] : [`@deepseek-ai/libreoffice-kit-${target}`, WASM]

const converterEntries: [string, (resolveEnginePackage: EnginePackageResolver) => Promise<unknown>][] = [
  ['createConverter', resolveEnginePackage => createConverter({ resolveEnginePackage })],
  ['createConverterFactory', resolveEnginePackage => createConverterFactory({ resolveEnginePackage })],
  ['discoverRuntime', resolveEnginePackage => discoverRuntime({ resolveEnginePackage })],
]

it.each(converterEntries)('%s reports resolver failures as unavailable', async (_entry, start) => {
  const resolve = rejecting()
  const failure = await start(resolve).then(() => undefined, (error: unknown) => error)
  expect(failure).toBeInstanceOf(ConversionError)
  expect(failure).toMatchObject({ code: 'unavailable', cause: sentinel })
  expect(resolve).toHaveBeenCalledExactlyOnceWith(fallbackNames[0])
})

it.each(converterEntries)('%s keeps a non-Error resolver throw as the unavailable cause', async (_entry, start) => {
  const failure = await start(() => { throw null }).then(() => undefined, (error: unknown) => error)
  expect(failure).toBeInstanceOf(ConversionError)
  expect(failure).toMatchObject({ code: 'unavailable', message: 'null', cause: null })
})

it('openDocument resolves its engine with the converter option resolver and rejects with its error unchanged', async () => {
  const resolve = rejecting()
  await expect(openDocument({ format: 'docx', bytes: documentFixture('Resolver', 'Fixture'), options: { resolveEnginePackage: resolve } }))
    .rejects.toBe(sentinel)
  expect(resolve).toHaveBeenCalledExactlyOnceWith(fallbackNames[0])
})

it('an invalid resolver result rejects as unavailable instead of selecting another engine', async () => {
  const resolve = vi.fn((_name: string) => 'relative/package.json')
  await expect(createConverter({ resolveEnginePackage: resolve }))
    .rejects.toMatchObject({ code: 'unavailable', message: expect.stringMatching(/non-absolute path for @deepseek-ai\/libreoffice-kit-.*: relative\/package\.json/) })
  expect(resolve).toHaveBeenCalledExactlyOnceWith(fallbackNames[0])
})

it('an injected MODULE_NOT_FOUND for the native package falls back to WASM through the same resolver', async () => {
  const resolve = vi.fn((name: string): string => {
    if (name === WASM) throw sentinel
    throw Object.assign(new Error('not shipped by this application'), { code: 'MODULE_NOT_FOUND' })
  })
  await expect(discoverRuntime({ resolveEnginePackage: resolve })).rejects.toMatchObject({ code: 'unavailable', cause: sentinel })
  expect(resolve.mock.calls.map(([name]) => name)).toEqual(fallbackNames)
})

it.each(converterEntries)('%s reports an absent opt-in WASM engine as unavailable with the install command', async (_entry, start) => {
  const absent = (name: string): never => { throw Object.assign(new Error(`Cannot find module '${name}/package.json'`), { code: 'MODULE_NOT_FOUND' }) }
  const failure = await start(absent).then(() => undefined, (error: unknown) => error)
  expect(failure).toBeInstanceOf(ConversionError)
  expect(failure).toMatchObject({ code: 'unavailable',
    message: expect.stringContaining(`Install it with: npm install ${WASM}@${ENGINE_VERSIONS.wasm}`),
    cause: { message: expect.stringContaining('No usable native LibreOfficeKit engine'), cause: { code: 'MODULE_NOT_FOUND' } } })
})

it('rejects a non-function resolver before resolving an engine', async () => {
  const invalid = { resolveEnginePackage: 'resolver' as unknown as EnginePackageResolver }
  await expect(createConverter(invalid)).rejects.toThrow(new TypeError('resolveEnginePackage must be a function.'))
  await expect(createConverterFactory(invalid)).rejects.toThrow(TypeError)
  await expect(discoverRuntime(invalid)).rejects.toThrow(new TypeError('resolveEnginePackage must be a function.'))
  await expect(openDocument({ format: 'docx', bytes: documentFixture('Resolver', 'Fixture'), options: invalid })).rejects.toThrow(TypeError)
})

it('discoverRuntime accepts and validates the same options as createConverter', async () => {
  const resolve = rejecting()
  await expect(discoverRuntime({ timeoutMs: 1000, fontDirectories: [], resolveEnginePackage: resolve })).rejects.toMatchObject({ cause: sentinel })
  for (const options of [null, [], 'options']) {
    await expect(discoverRuntime(options as unknown as Parameters<typeof discoverRuntime>[0])).rejects.toThrow(new TypeError('Converter options must be an object.'))
  }
  await expect(discoverRuntime({ timeout: 1 } as Parameters<typeof discoverRuntime>[0])).rejects.toThrow(new TypeError('Unknown converter option: timeout'))
  await expect(discoverRuntime({ timeoutMs: 0 })).rejects.toThrow(RangeError)
})
