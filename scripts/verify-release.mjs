/** A metadata check permits planned targets; a release check requires real payloads. */
import { verifyKitMetadata } from './verify-kit.mjs';
import { join } from 'node:path';
import { assert, verifyEngineMetadata, verifyEnginePackage } from './verify-artifacts.mjs';
import { isMain, kitManifest, kitNativeTargets, matchesReleaseTag, packageMatrix, readJson, releaseTag, releaseTargets, root, targets } from './platform-matrix.mjs';
import { retainedEngines } from './retained-engines.mjs';

/**
 * Check the engine workspace and, unless metadata-only, every staged engine payload.
 * @param options - Repository root, optional platform selection, and whether payloads must be present.
 * @returns the verified release version, check kind, and declared platform statuses.
 */
export function verifyRelease({ repo = root, platforms, metadataOnly = false } = {}) {
  const workspace = readJson(join(repo, 'package.json'));
  const adapter = verifyKitMetadata(kitManifest(repo));
  platforms ??= releaseTargets([], kitNativeTargets(adapter));
  assert(Array.isArray(platforms) && platforms.length > 0 && new Set(platforms).size === platforms.length,
    'Release platform selection must be nonempty and unique');
  for (const platform of platforms) assert(platform === 'wasm' || Object.hasOwn(targets, platform), `Unknown release target: ${platform}`);
  assert(workspace.private === true && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(workspace.version), 'The engine workspace must carry the family release version');
  const matrix = packageMatrix(repo);
  assert(JSON.stringify(matrix.map((row) => row.prebuild.platform).sort()) === JSON.stringify([...Object.keys(targets), 'wasm'].sort()), 'Declared engine package matrix is incomplete or duplicated');
  for (const row of matrix) {
    verifyEngineMetadata(row.manifest, row.prebuild);
  }
  const ref = process.env.GITHUB_REF ?? '';
  const matchingTag = ref.startsWith('refs/tags/') && matchesReleaseTag(ref.slice('refs/tags/'.length), workspace.version);
  if (ref.startsWith('refs/tags/libreoffice-kit-v')) assert(matchingTag, `Release tag/version mismatch; expected ${releaseTag(workspace.version)} or its candidate revision`);
  if (process.env.RELEASE_PUBLISH === 'true') assert(matchingTag, 'Publishing requires the matching libreoffice-kit-v* release tag');
  if (!metadataOnly) {
    const retained = retainedEngines(repo);
    for (const platform of platforms) {
      const row = matrix.find((entry) => entry.prebuild.platform === platform);
      assert(row, `Unknown release target: ${platform}`);
      const existing = retained.find(record => record.platform === platform);
      if (existing) assert(existing.name === row.manifest.name && existing.version === row.manifest.version && existing.version !== workspace.version,
        'Retained engine differs from the source dependency');
      else verifyEnginePackage(row.dir);
    }
  }
  return { version: workspace.version, check: metadataOnly ? 'metadata-only' : 'staged-artifacts', platforms: matrix.map((row) => ({ platform: row.prebuild.platform, status: row.prebuild.status })) };
}

if (isMain(import.meta.url)) {
  console.log(JSON.stringify(verifyRelease({ platforms: releaseTargets(process.argv.slice(2)), metadataOnly: process.argv.includes('--metadata-only') }), null, 2));
}
