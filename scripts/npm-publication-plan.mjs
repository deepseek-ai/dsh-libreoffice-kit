/** Select the npm packages of a release candidate; host qualification never selects or blocks them. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { kitPackageName, tarballName } from './platform-matrix.mjs';
import { sha256 } from './verify-artifacts.mjs';

/**
 * Every engine attached to the candidate and the Node API are published; engines
 * the candidate retains from npm stay external references.
 * @param release - Validated release manifest.
 * @returns attached engine records to publish and retained registry references.
 */
export function npmPublicationPlan(release) {
  const packages = [], retained = [];
  for (const record of release.packages) {
    if (record.registry) retained.push({ name: record.name, version: record.version, platform: record.platform, registry: record.registry });
    else packages.push(record);
  }
  return { packages, retained };
}

/**
 * Candidate assets npm publication reads, in canonical order.
 * @param release - Release manifest.
 * @returns `release.json`, each attached engine archive, then the Node API archive.
 */
export function npmCandidateFiles(release) {
  return ['release.json', ...npmPublicationPlan(release).packages.map(record => record.file),
    tarballName({ name: kitPackageName, version: release.version })];
}

/**
 * SHA-256 over the `<sha256>  <file>` lines of {@link npmCandidateFiles}. The
 * candidate workflow reports it; the mirror's publication requires its copies to match.
 * @param directory - Directory holding the candidate assets.
 * @param release - Release manifest read from that directory.
 * @returns lowercase hexadecimal digest.
 */
export function npmCandidateSha256(directory, release) {
  const lines = npmCandidateFiles(release).map(file => `${sha256(join(directory, file))}  ${file}\n`).join('');
  return createHash('sha256').update(lines).digest('hex');
}
