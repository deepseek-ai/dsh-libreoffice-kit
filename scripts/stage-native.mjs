/** Preserve Core's installed relative layout and record every redistributed byte. */
import { frameForwardingSdkFiles, verifyFrameForwardingSdkBuildSources } from '../engine/native/frame-forwarding-sdk.mjs';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { publicBuildValue } from '../engine/build-identity.mjs';
import { corePatchFiles } from '../engine/native/core-patches.mjs';
import { glibcMinimum } from '../engine/native/glibc-minimum.mjs';
import { source, verifyConfigureInput } from '../engine/native/configure.mjs';
import { isMain, readJson, root, targets } from './platform-matrix.mjs';
import { assert, sha256, verifyEnginePackage } from './verify-artifacts.mjs';
import { stageLinuxRuntime } from './stage-linux-runtime.mjs';
import { pruneNativePayload, stripNativePayload } from './slim-native.mjs';
import { assertUiCoreRevision } from '../engine/ui-resource-policy.mjs';

/** Publish build inputs without exposing the host Python installation directory. */
export function publicWebGpuReceipt(receipt, paths) {
  return publicBuildValue({ ...receipt, configure: receipt.configure.map(argument =>
    argument.startsWith('-DPython3_EXECUTABLE=')
      ? '-DPython3_EXECUTABLE=/build/libreoffice-kit/tools/python'
      : argument) }, paths);
}

export function stageNative({ platform, core, build, repo = root }) {
  assert(targets[platform], `Unknown native platform: ${platform}`);
  const configured = readFileSync(join(build, 'autogen.input'), 'utf8').trim().split('\n');
  verifyConfigureInput(platform, configured);
  const config = readFileSync(join(build, 'config_host.mk'), 'utf8');
  const staticLibraries = /^export DISABLE_DYNLOADING=TRUE$/m.test(config);
  assert(staticLibraries, 'Native engines require static Core linkage');
  assertUiCoreRevision(source.revision);
  const setting = (name) => {
    const match = config.match(new RegExp(`^(?:export )?${name}=(.*)$`, 'm'));
    assert(match && match[1], `Core build is missing ${name}`);
    return match[1];
  };
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: core, encoding: 'utf8' });
  assert(revision.status === 0 && revision.stdout.trim() === source.revision, 'Core source does not match the pinned revision');
  const instdir = setting('INSTDIR');
  const libraryDirectory = join(setting('INSTROOT'), setting('LIBO_LIB_FOLDER'));
  const relativeLibrary = relative(instdir, libraryDirectory).replaceAll('\\', '/');
  assert(relativeLibrary && !relativeLibrary.startsWith('..'), 'Core library directory escapes instdir');
  const omitted = [];
  if (targets[platform].os === 'darwin') {
    const alias = join(setting('INSTROOT'), 'MacOS/urelibs');
    assert(lstatSync(alias).isSymbolicLink() && realpathSync(alias) === realpathSync(libraryDirectory), 'Unexpected Core build-tool library alias');
    omitted.push(relative(instdir, alias).replaceAll('\\', '/'));
  }
  const dir = join(repo, 'packages', platform);
  const manifest = readJson(join(dir, 'package.json'));
  const prebuild = readJson(join(dir, 'prebuilds.json'));
  for (const part of ['bin', 'program', 'sources', 'licenses']) rmSync(join(dir, part), { recursive: true, force: true });
  for (const part of ['bin', 'sources', 'licenses']) mkdirSync(join(dir, part), { recursive: true });
  function copyInstalled(from, to, ancestors = new Set()) {
    if (omitted.includes(relative(instdir, from).replaceAll('\\', '/'))) return;
    const resolved = realpathSync(from);
    assert(!ancestors.has(resolved), `Core installation contains a symlink cycle: ${from}`);
    assert([build, core].some((base) => { const path = relative(base, resolved); return path === '' || (!path.startsWith('..') && !isAbsolute(path)); }), `Core installation links outside its source/build: ${from}`);
    const info = statSync(resolved);
    if (info.isDirectory()) {
      mkdirSync(to, { recursive: true });
      for (const child of readdirSync(resolved)) copyInstalled(join(resolved, child), join(to, child), new Set([...ancestors, resolved]));
    } else {
      assert(info.isFile(), `Unexpected Core installation special file: ${from}`);
      copyFileSync(resolved, to);
      chmodSync(to, info.mode & 0o777);
    }
  }
  copyInstalled(instdir, join(dir, 'program'));
  copyFileSync(join(build, `dsoffice${targets[platform].os === 'win32' ? '.exe' : ''}`), join(dir, prebuild.engine.executable));
  if (targets[platform].os !== 'win32') chmodSync(join(dir, prebuild.engine.executable), 0o755);
  copyFileSync(join(core, 'COPYING.MPL'), join(dir, 'licenses/LibreOffice-MPL-2.0.txt'));
  copyFileSync(join(repo, 'NOTICE'), join(dir, 'licenses/DeepSeek-Harness-MIT.txt'));
  const combinedLicense = join(build, 'workdir/CustomTarget/readlicense_oo/license/LICENSE.html');
  assert(existsSync(combinedLicense), 'Core build has not generated its dependency license notices');
  copyFileSync(combinedLicense, join(dir, 'licenses/LibreOffice-third-party.html'));
  const shaping = {
    resources: pruneNativePayload(dir, platform, `program/${relativeLibrary}`, { staticLibraries }),
    symbols: stripNativePayload(dir, platform),
  };
  const sourceFiles = ['engine/build-identity.mjs', 'engine/core-source.mjs', 'engine/document-operations.hxx', 'engine/ui-resource-policy.mjs', 'engine/native/worker.cxx', 'engine/native/load-diagnostics.hxx', 'engine/native/slideshow-probe.cxx', 'engine/native/editor-session.cxx', 'engine/native/editor-pixels.hxx', 'engine/native/editor-render.hxx', 'engine/native/frame-forwarding-unavailable.cxx', 'engine/native/graphite.hxx', 'engine/native/graphite.cxx', 'engine/native/ganesh.hxx', 'engine/native/ganesh.cxx', 'engine/native/ganesh-metal.mm', 'engine/native/ganesh-vulkan.cxx', 'engine/native/frame-forwarding-sdk.mjs', ...frameForwardingSdkFiles(repo), 'engine/native/configure.mjs', 'engine/native/core-patches.mjs', 'engine/native/bootstrap-windows.ps1', 'engine/native/build-helper.mjs', 'engine/native/build-platform.mjs', 'engine/native/core-environment.mjs', 'engine/native/glibc-minimum.mjs',
    'scripts/checkout-core.mjs', 'scripts/core-checkout.mjs',
    'scripts/build-native.mjs', 'scripts/rebuild-native-helper.mjs', 'scripts/stage-native.mjs', 'scripts/slim-native.mjs', 'scripts/stage-linux-runtime.mjs', 'scripts/pack-utils.mjs', 'scripts/platform-matrix.mjs', 'scripts/verify-artifacts.mjs',
    ...corePatchFiles(repo)];
  const packagedSource = [];
  const webgpuLicenses = [];
  if (/^(darwin|win32)-(arm64|x64)$/.test(platform)) {
    const prefix = join(build, 'dsh-webgpu');
    const receipt = readJson(join(prefix, 'receipt.json'));
    verifyFrameForwardingSdkBuildSources(repo, receipt);
    const dependencies = readJson(join(repo, 'packages/frame-forwarding/webgpu-dependencies.json'));
    assert(receipt.platform === platform, 'WebGPU build target differs from the engine');
    assert(receipt.sourceManifestSha256 === sha256(join(repo, 'packages/frame-forwarding/webgpu-dependencies.json')), 'WebGPU source manifest differs from the engine recipe');
    for (const [file, hash] of Object.entries(receipt.artifacts))
      assert(sha256(join(prefix, file)) === hash, `WebGPU installed artifact changed: ${file}`);
    cpSync(join(prefix, 'licenses'), join(dir, 'licenses/webgpu'), { recursive: true });
    for (const name of Object.keys(dependencies.dependencies))
      for (const file of Object.keys(receipt.artifacts).filter(file => file.startsWith(`licenses/${name}/`)))
        webgpuLicenses.push({ component: `WebGPU ${name}`, spdx: 'LicenseRef-WebGPU-Third-Party', path: `licenses/webgpu/${file.slice('licenses/'.length)}` });
    const destination = 'sources/webgpu-build.json';
    writeFileSync(join(dir, destination), `${JSON.stringify(publicWebGpuReceipt(receipt, { workspace: repo, source: core, build }), null, 2)}\n`);
    packagedSource.push(destination);
  }
  for (const file of sourceFiles) {
    const destination = `sources/${file}`;
    mkdirSync(join(dir, destination, '..'), { recursive: true });
    copyFileSync(join(repo, file), join(dir, destination));
    packagedSource.push(destination);
  }
  const version = ['MAJOR', 'MINOR', 'MICRO', 'PATCH'].map((part) => setting(`LIBO_VERSION_${part}`)).join('.');
  writeFileSync(join(dir, 'sources/core-source.json'), `${JSON.stringify(source, null, 2)}\n`);
  packagedSource.push('sources/core-source.json');
  writeFileSync(join(dir, 'sources/payload-shaping.json'), `${JSON.stringify(shaping, null, 2)}\n`);
  packagedSource.push('sources/payload-shaping.json');
  const changes = spawnSync('git', ['diff', '--binary', 'HEAD', '--'], { cwd: core, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert(changes.status === 0, 'Cannot record corresponding Core source changes');
  writeFileSync(join(dir, 'sources/core-changes.patch'), changes.stdout);
  packagedSource.push('sources/core-changes.patch');
  writeFileSync(join(dir, 'sources/core.json'), `${JSON.stringify({ ...source, version, omittedBuildAliases: omitted,
    configure: publicBuildValue(configured, { workspace: repo, source: core, build, tarballs: configured.find(flag => flag.startsWith('--with-external-tar=')).slice('--with-external-tar='.length) }),
    configureSha256: sha256(join(build, 'autogen.input')), buildIdentity: readJson(join(build, 'dsh-build-identity.json')) }, null, 2)}\n`);
  packagedSource.push('sources/core.json');
  function inventory(prefix) {
    return readdirSync(join(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
      const file = `${prefix}/${entry.name}`;
      assert(entry.isDirectory() || entry.isFile(), `Unexpected staged special file: ${file}`);
      return entry.isDirectory() ? inventory(file) : [[file, sha256(join(dir, file))]];
    });
  }
  const result = {
    ...prebuild, version: manifest.version, status: 'built',
    // Static macOS has no runtime libraries left in Frameworks. LOK resolves
    // its bootstrap relative to the parent of either sibling directory.
    engine: { ...prebuild.engine, programDirectory: `program/${staticLibraries && targets[platform].os === 'darwin'
      ? join(relativeLibrary, '..', 'Resources').replaceAll('\\', '/') : relativeLibrary}` },
    source: { ...source, version, files: packagedSource },
    licenses: [
      ...webgpuLicenses,
      { component: 'LibreOffice', spdx: 'MPL-2.0', path: 'licenses/LibreOffice-MPL-2.0.txt' },
      { component: 'DeepSeek Harness', spdx: 'MIT', path: 'licenses/DeepSeek-Harness-MIT.txt' },
      { component: 'LibreOffice bundled dependencies', spdx: 'LicenseRef-LibreOffice-Third-Party', path: 'licenses/LibreOffice-third-party.html' },
    ],
    files: Object.fromEntries(['bin', 'program', 'sources', 'licenses'].flatMap(inventory)),
  };
  stageLinuxRuntime(dir, result, { staticLibraries });
  if (platform.endsWith('-glibc')) result.engine.glibcMinimum = glibcMinimum(dir, Object.keys(result.files));
  writeFileSync(join(dir, 'prebuilds.json'), `${JSON.stringify(result, null, 2)}\n`);
  return verifyEnginePackage(dir);
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = (name) => { const index = args.indexOf(name); assert(index !== -1 && args[index + 1], `Required ${name}`); return args[index + 1]; };
  console.log(JSON.stringify(stageNative({ platform: value('--platform'), core: resolve(value('--source')), build: resolve(value('--build')) })));
}
