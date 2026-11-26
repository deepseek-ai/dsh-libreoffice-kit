/** Rehearse consumer installation without registry access or source-checkout resolution. */
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { npmEnvironment, pnpm, run } from './pack-utils.mjs';
import { assert, sha256, verifyEnginePackage } from './verify-artifacts.mjs';
import { auditMacOS } from './audit-macos.mjs';
import { verifyKitPackage } from './verify-kit.mjs';
import { hostTarget, isMain, kitDirectory, readJson, supportsNativePreview, root, tarballName, wasmName } from './platform-matrix.mjs';
import { materializeEngineArchive } from './engine-archive.mjs';
import { assertRenderingEvidence } from './rendering-evidence.mjs';
import { installOffline } from './install-offline.mjs';
import { capabilities as frameForwardingCapabilities, targets as frameForwardingTargets } from '../packages/frame-forwarding/scripts/metadata.mjs';

/**
 * Resolve the adapter tarball the rehearsal installs: the candidate directory's
 * own pack when the release staged one, otherwise `pnpm pack` of the built
 * workspace adapter, which substitutes the `workspace:*` engine ranges with the
 * exact engine versions; installation supplies prepared local archives.
 * @param directory - Release candidate directory.
 * @param work - Scratch directory holding the isolated npm configuration.
 * @returns the adapter manifest and the tarball to install.
 */
export function packAdapter(directory, work) {
  const adapterDirectory = kitDirectory();
  const manifest = readJson(join(adapterDirectory, 'package.json'));
  const staged = join(directory, tarballName(manifest));
  if (existsSync(staged)) return { manifest, file: staged };
  for (const entry of ['lib/index.js', 'lib/worker.js'])
    assert(existsSync(join(adapterDirectory, entry)), `Build the Node API before rehearsal: missing ${entry}`);
  const destination = join(work, 'adapters');
  mkdirSync(destination);
  pnpm(['--dir', adapterDirectory, 'pack', '--pack-destination', destination],
    { cwd: adapterDirectory, env: { ...process.env, ...npmEnvironment(work) } });
  const file = join(destination, tarballName(manifest));
  assert(existsSync(file), `The adapter pack produced no ${file}`);
  return { manifest, file };
}

/** Qualify every native host's engine and supported preview operations, and the SDK on its prebuilt platforms. */
export function verifyPackedInstall(directory, options = {}) {
  const wasmOnly = options.wasmOnly ?? (!options.nativeOnly && process.platform === 'linux');
  const { nativeOnly = !wasmOnly, expectedBackend = wasmOnly ? 'wasm' : 'native', keep } = options;
  assert(!(wasmOnly && nativeOnly), 'wasmOnly and nativeOnly are mutually exclusive');
  // The adapter never installs WASM; WASM qualification and fallback rehearsal depend on it explicitly. macOS and
  // Windows qualify only their native engine because their platform audits inspect the installed native package.
  assert(nativeOnly || !['darwin', 'win32'].includes(process.platform), 'macOS and Windows qualify only their native engine; qualify WASM on another host');
  if (keep) assert(!existsSync(keep), `Retained installation destination already exists: ${keep}`);
  const release = readJson(join(directory, 'release.json'));
  assert(release.schemaVersion === 1, 'Unsupported release manifest');
  const platform = hostTarget();
  if (!wasmOnly) assert(platform && release.platforms.includes(platform), `Release lacks host package ${platform}`);
  const selected = release.packages.filter((record) => [...(nativeOnly ? [] : ['wasm']), ...(wasmOnly ? [] : [platform])].includes(record.platform));
  assert(selected.length === (wasmOnly || nativeOnly ? 1 : 2), 'Release manifest omits an installed engine');
  const nativePreview = !wasmOnly && supportsNativePreview(selected.find(record => record.platform === platform));
  // The frame-forwarding SDK ships prebuilds only for its own platforms; Linux engines have none.
  const frameForwardingHost = !wasmOnly && frameForwardingTargets.includes(platform);
  assert(!options.frameForwardingLifecycle || frameForwardingHost, `The frame-forwarding SDK has no prebuild for ${wasmOnly ? 'WASM' : platform}`);
  for (const record of [...release.packages.filter(record => !record.registry), ...release.dependencies]) {
    assert(sha256(join(directory, record.file)) === record.sha256, `Tarball checksum mismatch: ${record.file}`);
  }
  const work = mkdtempSync(join(tmpdir(), 'libreoffice-kit-install-'));
  try {
    const installs = release.packages.map(record => ({ ...record, file: materializeEngineArchive(directory, record, join(work, 'engines')) }));
    const adapter = packAdapter(directory, work);
    const consumer = join(work, 'consumer');
    const archives = [...installs, ...release.dependencies.map(record => ({ ...record, file: join(directory, record.file) }))];
    // A consumer that wants WASM names the release's exact WASM archive, the same source its override supplies.
    const wasm = installs.find(record => record.platform === 'wasm');
    installOffline(consumer, adapter, archives, work, { direct: nativeOnly ? [] : [wasm] });
    for (const record of selected) verifyEnginePackage(join(consumer, 'node_modules', ...record.name.split('/')));
    const installedWasm = join(consumer, 'node_modules', ...wasmName.split('/'));
    if (nativeOnly) assert(!existsSync(installedWasm), 'Default installation must not install the WASM engine');
    else assert(readJson(join(installedWasm, 'package.json')).version === wasm.version, 'Installed WASM engine differs from the release version');
    if (wasmOnly && platform) {
      const installedNative = join(consumer, 'node_modules', '@deepseek-ai', `libreoffice-kit-${platform}`);
      if (existsSync(installedNative)) renameSync(installedNative, join(work, 'omitted-native'));
    }
    const macOS = !wasmOnly && process.platform === 'darwin' ? auditMacOS(join(consumer, 'node_modules', '@deepseek-ai', `libreoffice-kit-${platform}`)) : undefined;
    verifyKitPackage(join(consumer, 'node_modules', ...adapter.manifest.name.split('/')), true);
    let frameForwarding;
    if (frameForwardingHost) {
      const sdkConsumer = join(work, 'sdk-consumer');
      installOffline(sdkConsumer, adapter, archives, work, { omitOptional: true });
      assert(!existsSync(join(sdkConsumer, 'node_modules/koffi')), 'SDK-only installation contains Office pipe dependencies');
      for (const engine of release.packages)
        assert(!existsSync(join(sdkConsumer, 'node_modules', ...engine.name.split('/'))), 'SDK-only installation contains an Office engine');
      const installedKit = join(sdkConsumer, 'node_modules', ...adapter.manifest.name.split('/'));
      const sdkEnvironment = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' };
      for (const key of Object.keys(sdkEnvironment)) if (key.toLowerCase() === 'path') delete sdkEnvironment[key];
      sdkEnvironment.PATH = dirname(process.execPath);
      frameForwarding = JSON.parse(run(process.execPath,
        [join(root, 'packages/frame-forwarding/scripts/verify-installed.mjs'), installedKit, platform],
        { cwd: sdkConsumer, env: sdkEnvironment, timeout: 180_000 }));
      assert(frameForwarding.version === release.version && frameForwarding.protocolVersion === 2
        && JSON.stringify(frameForwarding.capabilities) === JSON.stringify(frameForwardingCapabilities)
        && frameForwarding.sourceCommit === release.source.commit && frameForwarding.target === platform,
      'Installed frame-forwarding identity differs from the candidate');
      const typecheck = JSON.parse(run(process.execPath,
        [join(root, 'packages/frame-forwarding/scripts/verify-installed-types.mjs'), installedKit],
        { cwd: sdkConsumer, env: sdkEnvironment, timeout: 180_000 }));
      assert(typecheck.typescriptConsumer === true, 'Installed frame-forwarding TypeScript consumer failed');
      frameForwarding.typescriptConsumer = true;
      frameForwarding.officeEnginesInstalled = 0;
      if (options.frameForwardingLifecycle) {
        const sdkRoot = join(root, 'packages/frame-forwarding');
        const tests = ['transport', 'c-consumer', 'node-producer', 'receiver-fault', 'relay-credit', 'keyed-producer', 'installed-presentation'];
        run(process.execPath, ['--test', '--test-concurrency=1', ...tests.map(name => `test/${name}.test.mjs`)], {
          cwd: sdkRoot, timeout: 900_000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '',
            DSH_FRAME_FORWARDING_PACKAGE_ROOT: join(installedKit, 'frame-forwarding') },
        });
        frameForwarding.lifecycle = true;
      }
    }
    cpSync(join(root, 'scripts/smoke-installed.mjs'), join(consumer, 'smoke.mjs'));
    cpSync(join(root, 'test/runtime-linked-fixture.mjs'), join(consumer, 'runtime-linked-fixture.mjs'));
    cpSync(join(root, 'test/runtime-embedded-pdf-fixture.mjs'), join(consumer, 'runtime-embedded-pdf-fixture.mjs'));
    mkdirSync(join(consumer, 'test'));
    mkdirSync(join(consumer, 'scripts'));
    cpSync(join(root, 'test/runtime-worksheet.mjs'), join(consumer, 'test/runtime-worksheet.mjs'));
    for (const file of ['runtime-cli-fuzz.mjs', 'runtime-fixture.mjs'])
      cpSync(join(root, 'test', file), join(consumer, 'test', file));
    cpSync(join(root, 'test/runtime-render-content.mjs'), join(consumer, 'test/runtime-render-content.mjs'));
    cpSync(join(root, 'scripts/rendering-evidence.mjs'), join(consumer, 'scripts/rendering-evidence.mjs'));
    // The zero-dependency PNG decoder is qualification tooling, outside the released package.
    cpSync(dirname(createRequire(import.meta.url).resolve('pngjs/package.json')), join(consumer, 'node_modules/pngjs'), { recursive: true });
    cpSync(join(root, 'test/fixtures'), join(consumer, 'test/fixtures'), { recursive: true });
    // Four cache states add 36 operations to the 14 conversion/raster checks.
    run(process.execPath, ['smoke.mjs', expectedBackend], { cwd: consumer,
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '',
        ...(process.env.LIBREOFFICE_RENDER_ARTIFACTS ? { LIBREOFFICE_RENDER_ARTIFACTS: resolve(process.env.LIBREOFFICE_RENDER_ARTIFACTS) } : {}) }, timeout: 1_200_000 });
    const result = readJson(join(consumer, 'smoke-result.json'));
    if (nativePreview) {
      run(process.execPath, ['--test', join(root, 'test/runtime-editor-background.test.mjs'), join(root, 'test/runtime-mixed-entries.test.mjs'),
        join(root, 'test/runtime-editor-comments.test.mjs')], {
        cwd: consumer, timeout: 600_000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '',
          LIBREOFFICE_RUNTIME_ENTRY: join(consumer, 'node_modules', ...adapter.manifest.name.split('/'), 'lib/index.js') },
      });
      result.backgroundPreview = true;
      result.mixedEntryPoints = true;
      result.hiddenAnnotations = true;
    }
    // Hosts qualifying both engines, which installed WASM explicitly beside the native default, rehearse the fallback.
    if (!wasmOnly && !nativeOnly) {
      const installedNative = join(consumer, 'node_modules', '@deepseek-ai', `libreoffice-kit-${platform}`);
      const omittedNative = join(work, 'omitted-native');
      renameSync(installedNative, omittedNative);
      try {
        run(process.execPath, ['smoke.mjs', 'wasm'], { cwd: consumer,
          env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '',
            ...(process.env.LIBREOFFICE_RENDER_ARTIFACTS ? { LIBREOFFICE_RENDER_ARTIFACTS: join(resolve(process.env.LIBREOFFICE_RENDER_ARTIFACTS), 'wasm-fallback') } : {}) },
          timeout: 1_200_000 });
        result.wasmFallback = readJson(join(consumer, 'smoke-result.json'));
        assert(result.wasmFallback.backend === 'wasm', 'Missing native package did not select WASM');
      } finally { renameSync(omittedNative, installedNative); }
    }
    let windowsLongCli;
    if (process.platform === 'win32') {
      const longConsumer = join(work, 'long-install', 'a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80));
      mkdirSync(dirname(longConsumer), { recursive: true });
      cpSync(consumer, longConsumer, { recursive: true });
      const receipt = join(work, 'long-cli.json');
      run(process.execPath, [join(root, 'scripts/smoke-installed-cli.mjs'), longConsumer, join(work, 'long-cli-images'), receipt],
        { cwd: consumer, timeout: 360_000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } });
      windowsLongCli = readJson(receipt);
      assertRenderingEvidence(windowsLongCli, 'native');
    }
    const windowsLongPaths = process.platform === 'win32' ? JSON.parse(run(process.execPath,
      [join(root, 'scripts/verify-windows-long-paths.mjs'), join(consumer, 'node_modules', '@deepseek-ai', `libreoffice-kit-${platform}`)],
      { timeout: 240_000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } })) : undefined;
    assert(result.backend === expectedBackend && result.pdfBytes > 100, 'Installed conversion did not return the expected PDF/backend');
    assert(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].every(format => result.formats?.[format]?.backend === result.backend && result.formats[format].pdfBytes > 100),
      'Installed conversion must include DOC, DOCX, XLS, XLSX, PPT, and PPTX PDFs');
    assert(result.embeddedGraphics?.pdfInEmf === true, 'Installed conversion must preserve embedded PDF graphics');
    assert(result.missingWorksheet?.backend === expectedBackend && result.missingWorksheet.cliRejected.length === 3 && result.missingWorksheet.recovered.length === 4, 'Installed worksheet rejection and recovery checks must pass');
    assert(result.cliFuzz?.backend === expectedBackend && result.cliFuzz.seeds >= 2 && result.cliFuzz.failures.length === 0,
      'Installed CLI fuzzing must pass, including an RTL workbook');
    assertRenderingEvidence(result.rendering, expectedBackend);
    assertRenderingEvidence(result.cliRendering, expectedBackend);
    if (keep) {
      mkdirSync(dirname(keep), { recursive: true });
      for (const file of ['smoke.mjs', 'runtime-linked-fixture.mjs', 'runtime-embedded-pdf-fixture.mjs', 'smoke-result.json'])
        rmSync(join(consumer, file));
      rmSync(join(consumer, 'test'), { recursive: true });
      rmSync(join(consumer, 'scripts'), { recursive: true });
      for (const backend of ['native', 'wasm'])
        rmSync(join(consumer, `smoke-${backend}`), { recursive: true, force: true });
      rmSync(join(consumer, 'node_modules/pngjs'), { recursive: true });
      try { renameSync(consumer, keep); }
      catch (error) {
        if (error.code !== 'EXDEV') throw error;
        try { cpSync(consumer, keep, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false }); }
        catch (error) { rmSync(keep, { recursive: true, force: true }); throw error; }
      }
    }
    // Record the installed adapter so a receipt proves which build converted.
    const adapterRecord = { name: adapter.manifest.name, version: adapter.manifest.version,
      file: basename(adapter.file), sha256: sha256(adapter.file) };
    return { ...result, ...(windowsLongPaths ? { windowsLongPaths, windowsLongCli } : {}), ...(macOS ? { macOS } : {}), ...(frameForwarding ? { frameForwarding } : {}), adapter: adapterRecord, installedOutsideRepository: true, network: 'offline', installScripts: true, compilerFreeInstall: true, optionalDependenciesPreserved: true, ...(keep ? { retainedInstallation: keep } : {}) };
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
}

if (isMain(import.meta.url)) {
  const directory = resolve(process.argv[2] ?? join(root, '.release/npm'));
  const keepIndex = process.argv.indexOf('--keep');
  if (keepIndex !== -1) assert(process.argv[keepIndex + 1] && !process.argv[keepIndex + 1].startsWith('--'), '--keep requires a destination path');
  const mode = process.argv.includes('--wasm-only') ? { wasmOnly: true, nativeOnly: false }
    : process.argv.includes('--native-only') ? { nativeOnly: true, wasmOnly: false } : {};
  assert(!(process.argv.includes('--wasm-only') && process.argv.includes('--native-only')), 'wasmOnly and nativeOnly are mutually exclusive');
  console.log(JSON.stringify(verifyPackedInstall(directory, { ...mode, ...(keepIndex === -1 ? {} : { keep: resolve(process.argv[keepIndex + 1]) }) })));
}
