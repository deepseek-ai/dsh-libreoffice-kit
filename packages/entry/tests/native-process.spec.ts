import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { spawnNative } from '../src/native-process.ts'

it('drains Unicode output and preserves arguments before reporting close', async () => {
  const args = ['', 'space and 中文', 'quote"', 'trailing\\', '%PATH%']
  const child = spawnNative(process.execPath, ['-e',
    "process.stdin.setEncoding('utf8');let input='';process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(1),input}));process.stderr.write('诊断'.repeat(80000));process.exitCode=7})",
    ...args], process.env)
  let output = '', errors = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk })
  const closed = once(child, 'close')
  child.stdin.end('输入\n')
  expect(await closed).toEqual([7, null])
  expect(JSON.parse(output)).toEqual({ args, input: '输入\n' })
  expect(errors).toBe('诊断'.repeat(80000))
  expect(child.stdout.destroyed).toBe(true)
  expect(child.stderr.destroyed).toBe(true)
})

it('runs more simultaneous bidirectional helpers than the default libuv thread pool', async () => {
  await Promise.all(Array.from({ length: 6 }, async () => {
    const child = spawnNative(process.execPath, ['-e',
      "require('node:fs').stat(process.execPath,e=>{if(e)throw e;process.stdout.write('ready');process.stdin.once('data',()=>process.exit(0))})"], process.env)
    child.stderr.resume()
    const closed = once(child, 'close')
    try {
      const [ready] = await once(child.stdout, 'data')
      expect(ready.toString()).toBe('ready')
      child.stdin.end('done')
      expect(await closed).toEqual([0, null])
    } finally { if (child.exitCode === null) child.kill('SIGKILL'); await closed }
  }))
})

it('settles missing executable failures and releases all pipes', async () => {
  const child = spawnNative(process.execPath + '.missing', [], process.env)
  let failure: Error | undefined
  child.on('error', error => { failure = error })
  child.stdout.resume(); child.stderr.resume()
  await new Promise<void>(resolve => child.once('close', () => resolve()))
  expect(failure).toMatchObject({ code: 'ENOENT' })
  expect(child.stdout.destroyed).toBe(true)
  expect(child.stderr.destroyed).toBe(true)
})

it('closes pipes after killing an initialized helper', async () => {
  const child = spawnNative(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], process.env)
  child.stderr.resume()
  const closed = once(child, 'close')
  try {
    await once(child.stdout, 'data')
    expect(child.kill('SIGKILL')).toBe(true)
    expect((await closed)[1]).toBe('SIGKILL')
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); await closed }
})

it('closes after a protocol reader pauses stdout and rejects the response', async () => {
  const child = spawnNative(process.execPath, ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"], process.env)
  child.stderr.resume()
  const closed = once(child, 'close')
  try {
    await once(child.stdout, 'data')
    child.stdout.pause()
    child.kill('SIGKILL')
    await Promise.race([closed, new Promise<void>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Paused protocol reader prevented cleanup')), 2000)
      void closed.then(() => clearTimeout(timer))
    })])
    expect(child.stdout.destroyed).toBe(true)
    expect(child.stderr.destroyed).toBe(true)
  } finally {
    child.stdout.resume(); child.stderr.resume()
    if (child.exitCode === null) child.kill('SIGKILL')
    await closed
  }
})

it('closes when the protocol reader pauses after the helper has already exited', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-late-response-'))
  const signal = join(root, 'respond')
  const child = spawnNative(process.execPath,
    [fileURLToPath(new URL('./native-late-response.mjs', import.meta.url)), 'exit', signal, '{"ok":false}'], process.env)
  child.stderr.resume()
  const closed = once(child, 'close')
  const reader = createInterface({ input: child.stdout })
  const response = once(reader, 'line')
  try {
    // The owner observes the helper's exit first; only then does the inherited stdout answer.
    while (child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 5))
    await writeFile(signal, '')
    expect(await response).toEqual(['{"ok":false}'])
    reader.close()
    await Promise.race([closed, new Promise<void>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('A protocol reader that paused after exit prevented cleanup')), 2000)
      void closed.then(() => clearTimeout(timer))
    })])
    expect(child.stdout.readableFlowing).toBe(false)
    expect(child.stdout.destroyed).toBe(true)
    expect(child.stderr.destroyed).toBe(true)
  } finally {
    child.stdout.resume(); child.stderr.resume()
    await closed
    await rm(root, { recursive: true, force: true })
  }
})
