/** Resolve installed, version-matched engine packages without downloads or compilation. */
import { createRequire } from 'node:module'
import { readFile, stat } from 'node:fs/promises'
import { lstatSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve, relative, sep, join } from 'node:path'

const require = createRequire(import.meta.url)

/** Node API release version returned by runtime discovery. */
export const ENGINE_VERSION = '0.2.4'

/** Exact compatible engine versions; unchanged platforms retain their published packages. */
export const ENGINE_VERSIONS: Readonly<Record<string, string>> = Object.freeze({
  'darwin-arm64': '0.2.4',
  'darwin-x64': '0.2.4',
  'linux-arm64-glibc': '0.2.4',
  'linux-x64-glibc': '0.2.4',
  'win32-arm64': '0.2.4',
  'win32-x64': '0.2.4',
  wasm: '0.2.4',
})

/** npm scope and name prefix shared by the engine packages this adapter installs. */
const ENGINE_PREFIX = '@deepseek-ai/libreoffice-kit'

/** Host diagnostic fields used to identify the runtime glibc version. */
export interface EngineHostReport {
  readonly header?: { readonly glibcVersionRuntime?: string }
}

/** Process identification and diagnostic report the resolver classifies the host with. */
export interface EngineResolutionHost {
  readonly platform?: string
  readonly arch?: string
  readonly report?: () => EngineHostReport
}

/** Engine installation fields both backends carry. */
interface EngineInstallation {
  /** Installed package root the manifest resolved to. */
  readonly root: string
  /** Program resources the engine loads: a real directory natively, a virtual path in WASM. */
  readonly programDirectory: string
  /** Recorded glibc floor when the native manifest declares one. */
  readonly glibcMinimum?: string
}

/** A resolved native LibreOfficeKit helper. */
export interface NativeEngine extends EngineInstallation {
  readonly backend: 'native'
  readonly executable: string
  /** Older pinned helpers load private files and do not implement the native preview protocol. */
  readonly legacyInputPath?: true
}

/** A resolved shared Node WebAssembly engine. */
export interface WasmEngine extends EngineInstallation {
  readonly backend: 'wasm'
  readonly loader: string
  readonly wasm: string
  readonly data: string
  readonly metadata: string
}

/** One resolved engine installation. */
export type Engine = NativeEngine | WasmEngine

/** Engine backend a conversion runs in. */
export type EngineBackend = Engine['backend']

/** Fields the engine manifest records; every asset path is validated before use. */
interface EngineAssets {
  readonly kind?: string
  readonly glibcMinimum?: unknown
  readonly executable?: unknown
  readonly programDirectory?: unknown
  readonly loader?: unknown
  readonly wasm?: unknown
  readonly data?: unknown
  readonly metadata?: unknown
}

/** The installed engine package manifest. */
interface EngineManifest {
  readonly name?: string
  readonly version?: string
}

/** The installed engine prebuild manifest. */
interface EnginePrebuildManifest {
  readonly schemaVersion?: number
  readonly version?: string
  readonly platform?: string
  readonly status?: string
  readonly engine?: EngineAssets
}

/**
 * Whether an installed engine package directory is present on the resolution path.
 * @param name - Engine package name.
 * @returns true when at least one resolution directory holds the package.
 */
export function installedPackageExists(name: string): boolean {
  return (require.resolve.paths(name) ?? []).some(directory => lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined)
}

/**
 * Return the optional package target for the current process ABI.
 * @param platform - Host operating system.
 * @param arch - Host CPU architecture.
 * @param report - Host diagnostic report used to identify glibc.
 * @returns the declared platform target, or undefined for an unsupported host.
 */
export function platformTarget(platform: string = process.platform, arch: string = process.arch,
  report: () => EngineHostReport = hostReport): string | undefined {
  if (!['arm64', 'x64'].includes(arch)) return undefined
  if (platform === 'darwin' || platform === 'win32') return `${platform}-${arch}`
  if (platform !== 'linux') return undefined
  return report().header?.glibcVersionRuntime ? `linux-${arch}-glibc` : undefined
}

/** @returns the host diagnostic report as the engine resolver reads it. */
function hostReport(): EngineHostReport {
  return process.report.getReport()
}

function asset(root: string, value: unknown): string {
  if (typeof value !== 'string' || !value || isAbsolute(value)) throw new Error('Engine manifest contains an invalid asset path.')
  const path = resolve(root, value)
  if (relative(root, path).startsWith(`..${sep}`) || relative(root, path) === '..') throw new Error('Engine asset escapes its installed package.')
  return path
}

function glibcVersion(value: unknown): number[] | undefined {
  return typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.test(value)
    && value.split('.').every(part => Number.isSafeInteger(Number(part))) ? value.split('.').map(Number) : undefined
}

/**
 * Map an engine package name to the absolute path of that package's installed `package.json`.
 * The resolver receives the platform package name (`@deepseek-ai/libreoffice-kit-<target>`) when the host has a
 * native target, and `@deepseek-ai/libreoffice-kit-wasm` when WASM is selected. To report an absent native package,
 * throw an error whose `code` is `MODULE_NOT_FOUND` (as `require.resolve` does); that selects WASM. Any other
 * failure, or a result that is not an absolute path to an existing file, rejects. The resolver must be synchronous. The adapter does not probe its own
 * installation for packages a caller resolver reports missing.
 */
export type EnginePackageResolver = (name: string) => string

/** Resolve engine packages from this module's installation with Node module resolution. */
function installedEnginePackage(name: string): string {
  return require.resolve(`${name}/package.json`)
}

/**
 * Check one resolved engine `package.json` path before reading it.
 * @param packageFile - Value the resolver returned.
 * @param name - Engine package name.
 * @returns the path unchanged.
 * @throws Error when the value is not an absolute path to an existing file.
 */
function resolvedManifest(packageFile: unknown, name: string): string {
  if (typeof packageFile !== 'string')
    throw new Error(`Engine package resolver must synchronously return a string path for ${name}; it returned ${packageFile === null ? 'null' : typeof packageFile}`)
  if (!isAbsolute(packageFile))
    throw new Error(`Engine package resolver returned a non-absolute path for ${name}: ${String(packageFile)}`)
  let file: boolean
  try { file = statSync(packageFile).isFile() } catch (error) {
    throw new Error(`Engine package resolver returned a missing path for ${name}: ${packageFile}`, { cause: error })
  }
  if (!file) throw new Error(`Engine package resolver returned a path that is not a file for ${name}: ${packageFile}`)
  return packageFile
}

/**
 * Whether a resolver failure reports the named package as absent rather than broken.
 * Node resolution also raises MODULE_NOT_FOUND for other modules, so the default resolver must name this package; a
 * caller resolver's code alone reports absence.
 */
function packageAbsent(error: unknown, name: string, resolvePackage: EnginePackageResolver): boolean {
  const failure = error as { code?: unknown; message?: unknown } | null
  return failure?.code === 'MODULE_NOT_FOUND' && (resolvePackage !== installedEnginePackage
    || (typeof failure.message === 'string' && failure.message.includes(`${name}/package.json`)))
}

/**
 * Prefer the installed compatible native engine; hosts without one use the WASM package when the consumer installed it.
 * @param resolvePackage - Engine package manifest resolver; defaults to Node resolution from this module.
 * @param packageExists - Whether a native package that resolved as `MODULE_NOT_FOUND` is nevertheless installed (and
 * therefore incomplete). Only the default resolver probes this module's installation; a caller resolver is the sole
 * authority on whether its packages exist.
 * @param host - Process identification and diagnostic report.
 * @returns the installed native engine, or the installed WASM engine.
 * @throws Error naming the exact WASM package to install when no native engine is usable and WASM is absent.
 */
export async function resolveEngine(resolvePackage: EnginePackageResolver = installedEnginePackage,
  packageExists: (name: string) => boolean = resolvePackage === installedEnginePackage ? installedPackageExists : () => false,
  { platform = process.platform, arch = process.arch, report = hostReport }: EngineResolutionHost = {}): Promise<Engine> {
  const details = platform === 'linux' ? report() : {}
  const target = platformTarget(platform, arch, () => details)
  let reason = `no native engine is built for ${platform}-${arch}${platform === 'linux' && ['arm64', 'x64'].includes(arch) ? ' without glibc' : ''}`
  if (target !== undefined) {
    const name = `${ENGINE_PREFIX}-${target}`
    let packageFile: string | undefined
    try { packageFile = resolvedManifest(resolvePackage(name), name) } catch (error) {
      // Missing native packages permit WASM; incomplete installed packages still reject.
      if (!packageAbsent(error, name, resolvePackage)) throw error
      if (packageExists(name)) throw new Error(`Installed LibreOfficeKit package is incomplete: ${name}`, { cause: error })
      reason = `${name} is not installed`
    }
    if (packageFile !== undefined) {
      const engine = await readEngine(packageFile, 'native', target)
      const minimum = glibcVersion(engine.glibcMinimum)
      const host = glibcVersion(details.header?.glibcVersionRuntime)
      const unsupported = minimum && host && minimum.some((part, index) => part > (host[index] ?? 0)
        && minimum.slice(0, index).every((prior, priorIndex) => prior === host[priorIndex]))
      if (!unsupported) return engine
      reason = `${name} requires glibc ${engine.glibcMinimum} or newer; this host has glibc ${details.header?.glibcVersionRuntime}`
    }
  }
  const wasm = `${ENGINE_PREFIX}-wasm`
  let wasmFile: unknown
  try { wasmFile = resolvePackage(wasm) } catch (error) {
    // WASM is never installed by default; name the exact package the consumer must add.
    if (!packageAbsent(error, wasm, resolvePackage)) throw error
    if (packageExists(wasm)) throw new Error(`Installed LibreOfficeKit package is incomplete: ${wasm}`, { cause: error })
    throw new Error(`No usable native LibreOfficeKit engine is available on this host (${reason}), and the portable WASM engine is not installed. `
      + `Install it with: npm install ${wasm}@${ENGINE_VERSIONS.wasm}`, { cause: error })
  }
  return readEngine(resolvedManifest(wasmFile, wasm), 'wasm', 'wasm')
}

async function engineAsset(root: string, value: unknown, name: string, kind: 'file' | 'directory'): Promise<string> {
  const path = asset(root, value)
  const status = await stat(path)
  if (kind === 'directory' ? !status.isDirectory() : !status.isFile()) throw new Error(`Installed LibreOfficeKit ${name} is not a ${kind}.`)
  if (name === 'executable' && process.platform !== 'win32' && !(status.mode & 0o111)) throw new Error('Installed LibreOfficeKit executable is not executable.')
  return path
}

async function readEngine(packageFile: string, backend: EngineBackend, target: string): Promise<Engine> {
  const root = dirname(packageFile)
  const [pkg, manifest] = await Promise.all([
    readFile(packageFile, 'utf8').then(text => JSON.parse(text) as EngineManifest),
    readFile(resolve(root, 'prebuilds.json'), 'utf8').then(text => JSON.parse(text) as EnginePrebuildManifest),
  ])
  const engine = manifest.engine
  if (pkg.name !== `${ENGINE_PREFIX}-${target}` || pkg.version !== ENGINE_VERSIONS[target] || manifest.version !== pkg.version || manifest.schemaVersion !== 1 || manifest.status !== 'built'
    || engine === undefined || engine.kind !== backend || manifest.platform !== target) throw new Error(`Installed LibreOfficeKit ${backend} package has an incompatible or incomplete manifest.`)
  const minimum = engine.glibcMinimum
  if (minimum !== undefined && (!target.endsWith('-glibc') || !glibcVersion(minimum))) throw new Error('Installed LibreOfficeKit engine has an invalid glibcMinimum.')
  const glibcFloor = minimum === undefined ? {} : { glibcMinimum: minimum as string }
  if (backend === 'native') {
    const executable = await engineAsset(root, engine.executable, 'executable', 'file')
    const directory = await engineAsset(root, engine.programDirectory, 'programDirectory', 'directory')
    return { backend, root, programDirectory: directory, executable,
      ...(['0.1.1', '0.1.5'].includes(String(pkg.version)) ? { legacyInputPath: true as const } : {}), ...glibcFloor }
  }
  // The WASM engine addresses its program resources inside the module's virtual filesystem.
  const programDirectory = String(engine.programDirectory)
  const loader = await engineAsset(root, engine.loader, 'loader', 'file')
  const wasm = await engineAsset(root, engine.wasm, 'wasm', 'file')
  const data = await engineAsset(root, engine.data, 'data', 'file')
  const metadata = await engineAsset(root, engine.metadata, 'metadata', 'file')
  return { backend, root, programDirectory, loader, wasm, data, metadata, ...glibcFloor }
}
