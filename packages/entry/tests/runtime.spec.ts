import { afterEach, expect, it, vi } from 'vitest'
import { discoverRuntime } from '../src/runtime.ts'
import { ENGINE_VERSION, platformTarget, resolveEngine } from '../src/engine.ts'

vi.mock('../src/engine.ts', async original => ({ ...await original<typeof import('../src/engine.ts')>(), resolveEngine: vi.fn(), platformTarget: vi.fn() }))
afterEach(() => vi.resetAllMocks())

it('discovers paths beside the installed API without launching the engine', async () => {
  vi.mocked(platformTarget).mockReturnValue('darwin-arm64')
  vi.mocked(resolveEngine).mockResolvedValue({ backend: 'native', root: '/engine', executable: '/engine/helper', programDirectory: '/engine/program' })
  expect(await discoverRuntime()).toEqual({ backend: 'native', nativePreview: true, version: ENGINE_VERSION,
    cliPath: expect.stringMatching(/[\\/]cli\.js$/), nodeApiPath: expect.stringMatching(/[\\/]index\.js$/) })
})
it('Linux native engines convert and render without native preview', async () => {
  for (const target of ['linux-x64-glibc', 'linux-arm64-glibc']) {
    vi.mocked(platformTarget).mockReturnValue(target)
    vi.mocked(resolveEngine).mockResolvedValue({ backend: 'native', root: '/engine', executable: '/engine/helper', programDirectory: '/engine/program', glibcMinimum: '2.28' })
    expect(await discoverRuntime()).toMatchObject({ backend: 'native', nativePreview: false })
  }
})
it('retained PDF helpers do not advertise native preview', async () => {
  vi.mocked(resolveEngine).mockResolvedValue({ backend: 'native', root: '/engine', executable: '/engine/helper', programDirectory: '/engine/program', legacyInputPath: true })
  expect(await discoverRuntime()).toMatchObject({ backend: 'native', nativePreview: false })
})
it('WASM exposes conversion without native preview', async () => {
  vi.mocked(resolveEngine).mockResolvedValue({ backend: 'wasm', root: '/engine', programDirectory: '/program', loader: '/loader', wasm: '/wasm', data: '/data', metadata: '/metadata' })
  expect(await discoverRuntime()).toMatchObject({ backend: 'wasm', nativePreview: false })
})
it('preserves engine selection failures as unavailable errors', async () => {
  const cause = new Error('missing platform package')
  vi.mocked(resolveEngine).mockRejectedValue(cause)
  await expect(discoverRuntime()).rejects.toMatchObject({ code: 'unavailable', cause })
})
it('passes no resolver by default and the caller resolver otherwise', async () => {
  vi.mocked(resolveEngine).mockResolvedValue({ backend: 'wasm', root: '/engine', programDirectory: '/program', loader: '/loader', wasm: '/wasm', data: '/data', metadata: '/metadata' })
  await discoverRuntime()
  const resolveEnginePackage = (name: string): string => `/engines/${name}/package.json`
  await discoverRuntime({ resolveEnginePackage })
  expect(vi.mocked(resolveEngine).mock.calls).toEqual([[undefined], [resolveEnginePackage]])
})
