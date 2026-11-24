/** Package metadata shared by release tooling; runtime selection belongs to the adapter package. */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const enginePrefix = '@deepseek-ai/libreoffice-kit';
/** Internal repository hosting qualified engine archives for application builds. */
export const releaseRepository = 'deepseek-harness/libreoffice-kit';
/** Repository maintaining the source and Actions builds referenced by release evidence. */
export const sourceRepository = releaseRepository;
/**
 * Public mirror whose master fast-forwards from the source repository's `public` branch.
 * Package manifests name it, and npm records provenance only for its publications.
 */
export const publicRepository = 'deepseek-ai/dsh-libreoffice-kit';
/** Repositories whose publish workflow may hold an npm trusted publisher. */
export const npmPublishingRepositories = Object.freeze([sourceRepository, publicRepository]);
export const wasmName = `${enginePrefix}-wasm`;
export const kitPackageName = '@deepseek-ai/libreoffice-kit';
export const nodeRange = '>=22.19.0';
export const targets = Object.freeze({
  'darwin-arm64': { os: 'darwin', cpu: 'arm64', runner: 'macos-15' },
  'darwin-x64': { os: 'darwin', cpu: 'x64', runner: 'macos-15-intel' },
  'linux-arm64-glibc': { os: 'linux', cpu: 'arm64', libc: 'glibc', runner: 'ubuntu-24.04-arm' },
  'linux-x64-glibc': { os: 'linux', cpu: 'x64', libc: 'glibc', runner: 'ubuntu-24.04' },
  'win32-arm64': { os: 'win32', cpu: 'arm64', runner: 'windows-11-arm' },
  'win32-x64': { os: 'win32', cpu: 'x64', runner: 'windows-2022' },
});

/** Exact package version selected for a platform by this checkout. */
export function engineVersion(platform, repo = root) {
  if (platform !== 'wasm' && !Object.hasOwn(targets, platform)) throw new Error(`Unknown engine platform: ${platform}`);
  return readJson(join(repo, 'packages', platform, 'package.json')).version;
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** The adapter package directory in this checkout; it declares this family's released engine targets. */
export function kitDirectory(repo = root) {
  return join(repo, 'packages/entry');
}

/** The adapter package manifest that declares this family's released engine targets. */
export function kitManifest(repo = root) {
  return readJson(join(kitDirectory(repo), 'package.json'));
}

/** Release tags identify this standalone kit family. */
export function releaseTag(version) {
  return `libreoffice-kit-v${version}`;
}

/** Prerelease candidates may have immutable revisions while retaining an unpublished npm version. */
export function matchesReleaseTag(tag, version) {
  const base = releaseTag(version);
  return tag === base || (version.includes('-') && typeof tag === 'string'
    && tag.startsWith(`${base}+candidate.`) && /^[1-9]\d*$/.test(tag.slice(`${base}+candidate.`.length)));
}

/**
 * Engines offering native preview, matching the adapter's discoverRuntime().nativePreview. Retained 0.1.x helpers
 * provide conversion and raster output without the native preview protocol, and Linux engines are qualified for
 * conversion and rendering only, so host qualification records preview evidence for macOS and Windows engines alone.
 */
export function supportsNativePreview(record) {
  return record.platform !== 'wasm' && targets[record.platform]?.os !== 'linux' && !['0.1.1', '0.1.5'].includes(record.version);
}

/**
 * Versioned download URL for one engine archive attached to the family release.
 * @param version - Engine family version.
 * @param file - Release asset file name.
 * @returns the asset URL, requiring authenticated build-time preparation for internal releases.
 */
export function releaseAssetUrl(version, file) {
  return `https://github.com/${releaseRepository}/releases/download/${releaseTag(version)}/${encodeURIComponent(file)}`;
}

/** Return the complete declared matrix, including targets without built assets. */
export function packageMatrix(repo = root) {
  return [...Object.keys(targets), 'wasm'].sort().map((platform) => {
    const dir = join(repo, 'packages', platform);
    return { dir, manifest: readJson(join(dir, 'package.json')), prebuild: readJson(join(dir, 'prebuilds.json')) };
  });
}

/** An unrecognized Linux libc is deliberately not treated as glibc. */
export function hostTarget(platform = process.platform, arch = process.arch, report = process.report?.getReport()) {
  if (platform !== 'linux') return Object.hasOwn(targets, `${platform}-${arch}`) ? `${platform}-${arch}` : undefined;
  if (!report?.header?.glibcVersionRuntime) return undefined;
  const candidate = `${platform}-${arch}-glibc`;
  return Object.hasOwn(targets, candidate) ? candidate : undefined;
}

/** The adapter declares released native packages; targets also contains unfinished build recipes. */
export function kitNativeTargets(manifest) {
  return Object.keys(manifest.optionalDependencies ?? {}).filter(name => name !== wasmName && name !== 'koffi').map((name) => {
    const platform = name.slice(enginePrefix.length + 1);
    if (!name.startsWith(`${enginePrefix}-`) || !Object.hasOwn(targets, platform)) throw new Error(`Unknown native optional dependency: ${name}`);
    return platform;
  });
}

/** Explicit development scopes may select a build recipe; defaults use the adapter's release declaration. */
export function releaseTargets(args, nativeTargets = kitNativeTargets(kitManifest())) {
  const wasmOnly = args.includes('--wasm-only');
  const index = args.indexOf('--platform');
  if (wasmOnly && index !== -1) throw new Error('--wasm-only and --platform are mutually exclusive');
  if (index !== -1) {
    const platform = args[index + 1];
    if (!Object.hasOwn(targets, platform)) throw new Error(`Unknown native platform: ${platform}`);
    return [platform, 'wasm'];
  }
  return wasmOnly ? ['wasm'] : [...nativeTargets, 'wasm'];
}

export function tarballName(manifest) {
  return `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`;
}

export function isMain(url) {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(url);
}
