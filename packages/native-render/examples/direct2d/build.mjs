/** Build the Windows native engine adapter and the test-only C reference. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
if (process.platform !== 'win32') throw new Error('This Direct2D adapter requires Windows')
const root = path.resolve(import.meta.dirname, '../..')
const sdk = JSON.parse(readFileSync(path.join(root, 'sdk.json'), 'utf8'))
const sdkLibrary = path.join(root, sdk.staticLibraries[`win32-${process.arch}`])
const output = path.resolve(process.argv[2])
const cReference = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined
const timings = process.argv.includes('--timings')
if (timings && !cReference) throw new Error('--timings requires the diagnostic C reference')
const definitions = [...(cReference ? ['/DDSH_D2D_DIAGNOSTIC'] : []), ...(timings ? ['/DDSH_D2D_TIMINGS'] : [])]
const include = process.env.DSH_NODE_INCLUDE, library = process.env.DSH_NODE_LIB
if (!include || !library) throw new Error('Set DSH_NODE_INCLUDE and DSH_NODE_LIB after loading the MSVC developer environment')
mkdirSync(output, { recursive: true })
const common = ['/nologo', '/std:c++17', '/O2', '/EHsc', '/MD', '/D_WIN32_WINNT=0x0602', `/I${path.join(root, 'include')}`, `/I${import.meta.dirname}`, `/I${include}`]
const sources = ['engine.cc', 'scene.cc'].map(file => path.join(import.meta.dirname, file))
const libraries = ['d2d1.lib', 'd3d11.lib', 'dxgi.lib', 'advapi32.lib', 'psapi.lib', 'dwmapi.lib']
const run = args => {
  const result = spawnSync('cl', args, { cwd: output, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Direct2D build failed (${result.status})`)
}
run([...common, ...definitions, '/DNAPI_VERSION=8', '/DNODE_GYP_MODULE_NAME=dsh_direct2d', '/LD', path.join(import.meta.dirname, 'addon.cc'), ...sources, path.join(root, 'src/win-delay-load.cc'), '/link', '/DELAYLOAD:node.exe', 'delayimp.lib', library, ...libraries, `/OUT:${path.join(output, 'direct2d.node')}`])
if (cReference) run([...common, ...definitions, path.resolve(cReference), ...sources, sdkLibrary, '/link', ...libraries, 'bcrypt.lib', `/OUT:${path.join(output, 'c-producer.exe')}`])
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const sourceFiles = ['engine.h', 'engine.cc', 'scene.h', 'scene.cc', 'addon.cc', 'build.mjs'].map(file => [`examples/direct2d/${file}`, path.join(import.meta.dirname, file)])
sourceFiles.push(...['dsh_render.h', 'dsh_render_engine.h', 'dsh_render_node.h'].map(file => [`include/${file}`, path.join(root, 'include', file)]))
if (cReference) sourceFiles.push(['cReference', path.resolve(cReference)], ['linkedSdk', sdkLibrary])
writeFileSync(path.join(output, 'engine-manifest.json'), JSON.stringify({ definitions, sources: Object.fromEntries(sourceFiles.map(([name, file]) => [name, digest(file)])), files: Object.fromEntries(['direct2d.node', ...(cReference ? ['c-producer.exe'] : [])].map(file => [file, digest(path.join(output, file))])) }, null, 2) + '\n')
