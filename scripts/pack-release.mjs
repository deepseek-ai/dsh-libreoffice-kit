/** Pack prevalidated engine payloads with npm, preserving native executable modes. */
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assert } from './verify-artifacts.mjs';
import { verifyRelease } from './verify-release.mjs';
import { npm, scratch } from './pack-utils.mjs';
import { isMain, kitDirectory, readJson, releaseTargets, root, tarballName } from './platform-matrix.mjs';
import { packDependencies } from './pack-dependencies.mjs';
import { packEngineArchive } from './engine-archive.mjs';
import { releaseSource } from './release-source-tag.mjs';
import { retainedEngines } from './retained-engines.mjs';

/** Copy declared payloads and package metadata without modifying the source package. */
export function stagePackage(dir, destination, manifest) {
  mkdirSync(destination);
  for (const file of manifest.files) cpSync(join(dir, file), join(destination, file), { recursive: true });
  writeFileSync(join(destination, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Pack every declared engine plus the adapter's installed dependency closure.
 * @param destination - Empty absolute directory receiving the tarballs.
 * @param platforms - Released platforms, native targets followed by `wasm`.
 * @param repo - Engine workspace root.
 * @returns the release manifest written to `release.json`.
 */
export function packRelease(destination, platforms, repo = root, env = process.env) {
  const checked = verifyRelease({ repo, platforms });
  const retained = retainedEngines(repo);
  const source = releaseSource(checked.version, env.GITHUB_SHA,
    env.LIBREOFFICE_KIT_RELEASE_PR === undefined ? undefined : Number(env.LIBREOFFICE_KIT_RELEASE_PR), env.LIBREOFFICE_KIT_RELEASE_TAG);
  mkdirSync(destination, { recursive: true });
  assert(readdirSync(destination).length === 0, 'Pack destination must be empty; existing artifacts are never overwritten');
  const work = scratch('pack-release-');
  const packages = [];
  try {
    for (const platform of platforms) {
      const dir = join(repo, 'packages', platform);
      const manifest = readJson(join(dir, 'package.json'));
      const existing = retained.find(record => record.platform === platform);
      if (existing) {
        assert(existing.name === manifest.name && existing.version === manifest.version && existing.version !== checked.version,
          'Retained engine differs from the source dependency');
        packages.push(existing);
        continue;
      }
      npm(['pack', '--json', '--ignore-scripts', '--pack-destination', work], dir, work);
      const gzip = join(work, tarballName(manifest));
      packages.push({ name: manifest.name, version: manifest.version, platform, ...packEngineArchive(gzip, destination, manifest) });
      rmSync(gzip);
    }
    const dependencies = packDependencies(kitDirectory(repo), join(destination, 'dependencies'), work);
    const result = { schemaVersion: 1, version: checked.version, source, platforms, packages, dependencies };
    writeFileSync(join(destination, 'release.json'), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(destination, 'publish-order.txt'), `${packages.filter(entry => !entry.registry).map((entry) => entry.file).join('\n')}\n`);
    return result;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const destination = args[0] && !args[0].startsWith('--') ? resolve(args.shift()) : join(root, '.release/npm');
  console.log(JSON.stringify(packRelease(destination, releaseTargets(args)), null, 2));
}
