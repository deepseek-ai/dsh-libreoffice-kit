/** Offline discovery of the installed engine and public entry points. */
import { fileURLToPath } from 'node:url'
import { ENGINE_VERSION, platformTarget, resolveEngine } from './engine.ts'
import { resolveOptions } from './options.ts'
import type { ConverterOptions } from './index.ts'
import { ConversionError, failureMessage } from './errors.ts'

/** Paths use the same installed Node API and precompiled engine as createConverter. */
export interface RuntimeInfo {
  readonly version: string
  readonly backend: 'native' | 'wasm'
  /**
   * Whether the selected engine offers native preview through openDocument; independent of GPU availability.
   * Linux engines convert and render only.
   */
  readonly nativePreview: boolean
  readonly cliPath: string
  readonly nodeApiPath: string
}

/**
 * Inspect installed engine metadata without starting, downloading, or building an engine.
 * @param options - The options of a later createConverter call, validated the same way; only `resolveEnginePackage`
 * affects discovery, so both select the same engine.
 * @returns Public entry paths, Node API version, and selected backend.
 * @throws TypeError or RangeError for options createConverter would reject.
 * @throws ConversionError when the installed engine is unavailable or invalid.
 */
export async function discoverRuntime(options?: ConverterOptions): Promise<RuntimeInfo> {
  resolveOptions(options)
  try {
    const engine = await resolveEngine(options?.resolveEnginePackage)
    // Linux engines are qualified for conversion and rendering only; openDocument rejects them as well.
    const nativePreview = engine.backend === 'native' && !engine.legacyInputPath && !platformTarget()?.startsWith('linux-')
    return { version: ENGINE_VERSION, backend: engine.backend, nativePreview,
      cliPath: fileURLToPath(new URL('./cli.js', import.meta.url)),
      nodeApiPath: fileURLToPath(new URL('./index.js', import.meta.url)) }
  } catch (cause) {
    throw new ConversionError('unavailable', failureMessage(cause), { cause })
  }
}
