/** Native helper double that exits before stdout answers; a detached responder keeps the inherited pipes open. */
import { spawn } from 'node:child_process'
import { existsSync, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const [role, signal, response, trailing] = process.argv.slice(2)
if (role === 'respond') {
  // Answer only after the owner has observed the helper's exit; trailing output follows once the reader stopped.
  const deadline = Date.now() + 10_000
  const poll = () => {
    if (existsSync(signal)) {
      writeSync(1, `${response}\n`)
      if (trailing !== undefined) setTimeout(() => writeSync(1, `${trailing}\n`), 300)
    } else if (Date.now() < deadline) setTimeout(poll, 5)
  }
  poll()
} else {
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'respond', signal, response, ...(trailing === undefined ? [] : [trailing])],
    { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true }).unref()
  process.exitCode = 1
}
