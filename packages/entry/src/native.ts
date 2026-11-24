/** Per-render native helper process ownership and bounded result transport. */
import { spawnNative } from './native-process.ts'
import { copyFile, mkdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, relative } from 'node:path'
import { ConversionError, failureCode } from './errors.ts'
import { profileXml } from './profile.ts'
import { LOCALIZED_FONT_SEARCH_NAMES } from './native-font-names.ts'
import type { FontSubstitution } from './font-loader.ts'
import type { ConversionSpec } from './operations.ts'
import type { NativeEngine } from './engine.ts'
import type { ResolvedOptions } from './options.ts'

// LibreOffice 26.8 PhysicalFontCollection retains these search names when the compatible font is absent.
const METRIC_SEARCH_NAMES = new Map<string, string>([
  ['timesnewroman', 'liberationserif'], ['arial', 'liberationsans'], ['arialnarrow', 'liberationsansnarrow'],
  ['couriernew', 'liberationmono'], ['cambria', 'caladea'], ['calibri', 'carlito'],
  ['bundessans', 'calibri'], ['bundessansoffice', 'calibri'], ['bundessansregular', 'calibri'],
  ['bundesserif', 'cambria'], ['bundesserifoffice', 'cambria'], ['bundesserifregular', 'cambria'],
])

/** Environment variables the helper inherits from the embedding process. */
const NATIVE_ENVIRONMENT_KEYS = ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'TZ', 'OFFICE_GRAPHITE_DIAGNOSTICS', 'OFFICE_LOAD_DIAGNOSTICS'] as const

function fontSearchName(value: string): string {
  const name = value.replaceAll(/[\uff00-\uff5e]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .replaceAll(/[A-Z]/g, character => character.toLowerCase()).replaceAll(/[^a-z0-9;()\u0080-\uffff]/g, '')
  return LOCALIZED_FONT_SEARCH_NAMES.get(name) ?? name
}

function xmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

/**
 * Fontconfig rules for helpers that resolve fonts through Fontconfig. On Linux, VCL asks Fontconfig's pre-match
 * substitution before its own substitution table, so each missing document family accepts its selected substitute
 * with the requested family's binding; a closer language match therefore cannot replace it. The rules declare no
 * font directories: the helper registers the imported files, which keeps host fonts excluded.
 */
function nativeFontConfig(substitutions: readonly FontSubstitution[]): string {
  const aliases = substitutions.map(({ family, substitute }) =>
    `<alias binding="same"><family>${xmlText(family)}</family><accept><family>${xmlText(substitute)}</family></accept></alias>`)
  return `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig>${aliases.join('')}</fontconfig>\n`
}

/**
 * Write missing-family choices into the private profile's VCL substitution table, and on Linux into the profile's
 * Fontconfig rules, which the helper selects in place of the host configuration.
 * Installed originals and metric-compatible fonts are resolved before this table by LibreOffice.
 * @param profile - Existing, conversion-owned profile directory.
 * @param substitutions - Missing document families and the selected installed family.
 * @param platform - Host operating system.
 * @returns Resolves after the exclusive profile files are written; empty choices still disable the interactive CSV warning.
 */
export async function prepareNativeFontProfile(profile: string, substitutions: readonly FontSubstitution[],
  platform: string = process.platform): Promise<void> {
  const families = new Map<string, string>(substitutions.map(({ family, substitute }) => [fontSearchName(family), substitute] as const))
  for (const [family, substitute] of [...families]) {
    for (let alias = METRIC_SEARCH_NAMES.get(family); alias; alias = METRIC_SEARCH_NAMES.get(alias)) {
      if (!families.has(alias)) families.set(alias, substitute)
    }
  }
  const nodes = [...families].map(([family, substitute]) => `<node oor:name="${xmlText(family)}" oor:op="replace"><prop oor:name="SubstFonts" oor:op="fuse"><value>${xmlText(substitute)}</value></prop></node>`).join('')
  const xml = profileXml(nodes)
  const user = join(profile, 'user')
  await mkdir(user, { mode: 0o700 })
  await writeFile(join(user, 'registrymodifications.xcu'), xml, { flag: 'wx', mode: 0o600 })
  if (platform === 'linux') await writeFile(join(profile, 'fonts.conf'), nativeFontConfig(substitutions), { flag: 'wx', mode: 0o600 })
}

/**
 * Native conversion and rendering disable printer discovery to avoid driver UI and network waits.
 * Linux searches the verified program directory; ambient loader overrides and credentials are excluded.
 * @param profile - Conversion-owned profile directory the helper treats as home.
 * @param programDirectory - Verified engine program directory.
 * @param source - Embedding process environment.
 * @param platform - Host operating system.
 * @returns the environment the helper starts with.
 */
export function nativeEnvironment(profile: string, programDirectory: string, source: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of NATIVE_ENVIRONMENT_KEYS) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  if (platform === 'linux') env.LD_LIBRARY_PATH = programDirectory
  return Object.assign(env, {
    HOME: profile, USERPROFILE: profile, TMPDIR: profile, TMP: profile, TEMP: profile,
    SAL_DISABLE_PRINTERLIST: '1', SAL_DISABLE_DEFAULTPRINTER: '1',
  })
}

/**
 * Prepare short Windows engine paths owned by the caller's private profile.
 * @param engine - Verified engine installation; its resources remain in place.
 * @param profile - Private operation directory that owns the temporary executable and junction.
 * @returns Engine paths and a release function to call once, after the helper closes and before removing the profile.
 */
export async function prepareNativeEngine(engine: NativeEngine, profile: string): Promise<{ engine: NativeEngine; release(): Promise<void> }> {
  if (process.platform !== 'win32' || (engine.executable.length < 260 && engine.programDirectory.length < 260))
    return { engine, release: async () => {} }
  const root = join(profile, 'engine')
  await symlink(engine.root, root, 'junction')
  try {
    const executable = join(profile, 'dsoffice.exe')
    await copyFile(engine.executable, executable, constants.COPYFILE_EXCL)
    return { engine: { ...engine, root, executable, programDirectory: join(root, relative(engine.root, engine.programDirectory)) },
      release: () => unlink(root) }
  } catch (error) { await unlink(root); throw error }
}

/**
 * Keep Windows engine resources reachable through a short profile-owned path until the helper exits.
 * @param engine - Verified engine installation; its resources remain in place.
 * @param profile - Private operation directory that owns the temporary executable and junction.
 * @param run - Operation that settles only after its helper closes.
 * @returns The operation result after removing the resource junction.
 */
export async function withNativeEngine<T>(engine: NativeEngine, profile: string,
  run: (engine: NativeEngine) => Promise<T>): Promise<T> {
  const prepared = await prepareNativeEngine(engine, profile)
  try { return await run(prepared.engine) } finally { await prepared.release() }
}

/**
 * Prepare the document transport accepted by the pinned helper.
 * @param engine - Resolved helper and input protocol.
 * @param input - Owned document bytes and validated format.
 * @param profile - Private directory retained until the helper exits and removed by the operation owner.
 * @param signal - Cancellation of input preparation.
 * @returns Helper arguments and an optional binary stdin prefix.
 */
export async function prepareNativeInput(engine: NativeEngine, input: { bytes: Uint8Array; format: string }, profile: string,
  signal: AbortSignal): Promise<{ args: string[]; bytes?: Uint8Array }> {
  signal.throwIfAborted()
  if (engine.legacyInputPath) {
    const path = join(profile, `source.${input.format}`)
    await writeFile(path, input.bytes, { flag: 'wx', mode: 0o600, signal })
    return { args: ['--input-path', path] }
  }
  return { args: ['--input-bytes', String(input.bytes.byteLength), '--input-format', input.format], bytes: input.bytes }
}

/**
 * Run one native conversion and await bounded result transport.
 * @param engine - Resolved native engine installation.
 * @param options - Validated conversion limits.
 * @param input - Owned source bytes and format; older pinned helpers receive a private input file.
 * @param output - Private PDF path inside the conversion scratch directory.
 * @param profile - Conversion-owned profile directory.
 * @param fonts - Installed font files the helper may load.
 * @param substitutions - Missing families and their selected installed substitutes.
 * @param signal - Cancellation; it kills the helper and awaits its exit.
 * @param operation - Validated output format, recalculation, and worksheet selection.
 * @throws ConversionError for a reported conversion failure, and the abort reason for cancellation.
 */
export async function runNative(engine: NativeEngine, options: ResolvedOptions, input: { bytes: Uint8Array; format: string }, output: string, profile: string,
  fonts: readonly string[], substitutions: readonly FontSubstitution[], signal: AbortSignal,
  operation: Pick<ConversionSpec, 'format' | 'recalculate' | 'sheet'> = { format: 'pdf', recalculate: false }): Promise<void> {
  signal.throwIfAborted()
  await prepareNativeFontProfile(profile, substitutions)
  signal.throwIfAborted()
  return withNativeEngine(engine, profile, async engine => {
    signal.throwIfAborted()
    const env = nativeEnvironment(profile, engine.programDirectory)
    const transport = await prepareNativeInput(engine, input, profile, signal)
    signal.throwIfAborted()
    const child = spawnNative(engine.executable, ['--program-directory', engine.programDirectory, ...transport.args,
      '--output-path', output, '--profile-directory', profile, '--max-output-bytes', String(options.maxOutputBytes),
      '--max-image-resolution', String(options.maxImageResolution), '--format', operation.format, '--recalculate', String(operation.recalculate),
      ...(operation.sheet === undefined ? [] : ['--sheet', operation.sheet]), ...fonts.flatMap(path => ['--font-file', path])],
    env)
    let stdout = ''
    let stderr = ''
    let failure: Error | undefined
    const abort = () => { failure ??= signal.reason; child.kill('SIGKILL') }
    signal.addEventListener('abort', abort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 65_536) { failure ??= new Error('LibreOffice helper exceeded its response limit.'); child.kill('SIGKILL') }
    })
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-65_536) })
    child.stdin.on('error', error => { failure ??= error; child.kill('SIGKILL') })
    child.stdin.end(transport.bytes)
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', (error) => { failure ??= error })
        child.once('close', (code, signal) => {
          if (signal === 'SIGXFSZ') failure ??= new ConversionError('output-too-large', 'LibreOffice exceeded its output file-size limit.')
          if (failure) reject(failure); else resolve(code)
        })
      })
      signal.throwIfAborted()
      let result: { ok?: boolean; error?: string }
      try { result = JSON.parse(stdout) as { ok?: boolean; error?: string } } catch (cause) { throw new Error(`LibreOffice helper returned an invalid response (exit ${code}). ${stderr}`, { cause }) }
      if (code !== 0 || result.ok !== true) throw new ConversionError(failureCode(result), `LibreOffice native conversion failed: ${result.error ?? stderr}`)
    } finally { signal.removeEventListener('abort', abort) }
  })
}
