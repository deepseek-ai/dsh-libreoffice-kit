/** The default resolver distinguishes this package's absence from Node resolution failures naming another module. */
import { expect, it, vi } from 'vitest'

const probe = vi.hoisted(() => ({ resolve: undefined as ((id: string) => string) | undefined }))
vi.mock('node:module', async original => {
  const actual = await original<typeof import('node:module')>()
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const real = actual.createRequire(url)
      const resolve = Object.assign((id: string, options?: { paths?: string[] }) => probe.resolve ? probe.resolve(id) : real.resolve(id, options),
        { paths: real.resolve.paths })
      return Object.assign((id: string) => real(id), real, { resolve })
    },
  }
})

const { ENGINE_VERSIONS, resolveEngine } = await import('../src/engine.ts')
const darwin = { platform: 'darwin', arch: 'arm64' } as const
const NATIVE = '@deepseek-ai/libreoffice-kit-darwin-arm64'
const sentinel = new Error('wasm sentinel')
const notFound = (message: string): Error => Object.assign(new Error(message), { code: 'MODULE_NOT_FOUND' })

it('selects WASM only when Node resolution names the requested package.json', async () => {
  const requests: string[] = []
  probe.resolve = id => {
    requests.push(id)
    if (id.includes('-wasm/')) throw sentinel
    throw notFound(`Cannot find module '${NATIVE}/package.json'`)
  }
  try {
    await expect(resolveEngine(undefined, () => false, darwin)).rejects.toBe(sentinel)
    expect(requests).toEqual([`${NATIVE}/package.json`, '@deepseek-ai/libreoffice-kit-wasm/package.json'])
  } finally { probe.resolve = undefined }
})

it('rejects a MODULE_NOT_FOUND that names another module instead of selecting WASM', async () => {
  const failure = notFound("Cannot find module 'unrelated'")
  probe.resolve = () => { throw failure }
  try {
    await expect(resolveEngine(undefined, () => false, darwin)).rejects.toBe(failure)
  } finally { probe.resolve = undefined }
})

it('reports an absent WASM package only when Node resolution names its package.json', async () => {
  const absent = notFound("Cannot find module '@deepseek-ai/libreoffice-kit-wasm/package.json'")
  const unrelated = notFound("Cannot find module 'unrelated'")
  const nativeAbsent = (wasm: Error) => (id: string): never => { throw id.includes('-wasm/') ? wasm : notFound(`Cannot find module '${NATIVE}/package.json'`) }
  try {
    probe.resolve = nativeAbsent(absent)
    await expect(resolveEngine(undefined, () => false, darwin)).rejects.toMatchObject({
      message: expect.stringContaining(`npm install @deepseek-ai/libreoffice-kit-wasm@${ENGINE_VERSIONS.wasm}`), cause: absent })
    probe.resolve = nativeAbsent(unrelated)
    await expect(resolveEngine(undefined, () => false, darwin)).rejects.toBe(unrelated)
  } finally { probe.resolve = undefined }
})
