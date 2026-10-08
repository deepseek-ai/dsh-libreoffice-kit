/** Select npm packages with successful host receipts and bind approval to skipped packages. */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { kitPackageName, readJson } from './platform-matrix.mjs';
import { sha256 } from './verify-artifacts.mjs';

/** Missing qualification records select no packages; malformed records still reject. */
export function readQualification(directory, release) {
  const file = join(directory, 'verification.json');
  return existsSync(file) ? readJson(file) : { source: release.source, sourceCommit: release.source.commit,
    releaseManifestSha256: sha256(join(directory, 'release.json')), platforms: [] };
}

/** Derive the publication subset after candidate and receipt integrity validation. */
export function npmPublicationPlan(directory, release) {
  const evidence = readQualification(directory, release);
  const packages = [], skipped = [];
  for (const record of release.packages) {
    const receipt = evidence.platforms.find(host => host.platform === record.platform);
    if (receipt?.passed === true) packages.push(record);
    else skipped.push({ name: record.name, version: record.version, platform: record.platform,
      reason: receipt ? 'qualification-failed' : 'missing-qualification' });
  }
  const includeAdapter = packages.length > 0;
  if (!includeAdapter) skipped.push({ name: kitPackageName, version: release.version, platform: 'Node API', reason: 'no-qualified-engine' });
  return { packages, skipped, includeAdapter };
}

/** The user's second confirmation applies only to these source, package bytes and skips. */
export function skipApprovalSha256(publication) {
  if (publication.skipped.length === 0) return null;
  return createHash('sha256').update(JSON.stringify({ source: publication.source,
    releaseManifestSha256: publication.releaseManifestSha256,
    packages: publication.packages.map(({ name, version, sha256 }) => ({ name, version, sha256 })),
    skipped: publication.skipped })).digest('hex');
}
