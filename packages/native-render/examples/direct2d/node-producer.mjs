/** Test-only Node runner: business input in JS, continuous drawing on the SDK worker. */
import { createRequire } from 'node:module'
import { createDirect2DProducer } from './producer.js'
const [endpoint, enginePath, preference, scene = 'vectors', period = '16'] = process.argv.slice(2)
const { getProcessMemory } = createRequire(import.meta.url)(enginePath)
let failure, memory
const producer = createDirect2DProducer({ endpoint, addonPath: enginePath, adapter: preference, scene, frameIntervalMs: Number(period), maxPendingOperations: 32, operationTimeoutMs: 10000 }, error => { failure = error })
process.stdin.once('data', () => { memory = getProcessMemory(); memory.stages = JSON.parse(memory.stages); void producer.close() })
try {
  await producer.ready
  await producer.closed
  if (failure) throw failure
  console.log(JSON.stringify({ ...memory, nodeMemory: process.memoryUsage(), node: process.versions.node }))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally { process.stdin.pause(); await producer.close() }
