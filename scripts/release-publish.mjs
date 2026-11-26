/** Publish only an explicitly verified, complete engine family as GitHub Release assets. */
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assert, sha256 } from './verify-artifacts.mjs';
import { auditReleaseCandidate } from './release-privacy.mjs';
import { validateReleaseSource, verifyReleaseSourceTag } from './release-source-tag.mjs';
import { enginePrefix, isMain, kitPackageName, readJson, releaseRepository, releaseTargets, supportsNativePreview, root, tarballName, wasmName } from './platform-matrix.mjs';
import { verifyEngineArchiveRecord } from './engine-archive.mjs';
import { assertRenderingEvidence } from './rendering-evidence.mjs';
import { auditNpmArchive } from './publication-privacy.mjs';
import { capabilities as frameForwardingCapabilities, targets as frameForwardingTargets } from '../packages/frame-forwarding/scripts/metadata.mjs';

/** Read package metadata from qualified bytes, never from a candidate's executable scripts. */
export function candidateAdapter(directory, release) {
  const identity = { name: kitPackageName, version: release.version };
  const { manifest } = auditNpmArchive(join(directory, tarballName(identity)));
  assert(manifest.name === identity.name && manifest.version === identity.version, 'Candidate adapter identity differs from release');
  return manifest;
}

/** Missing qualification records list no hosts; malformed records still reject. */
function readQualification(directory, release) {
  const file = join(directory, 'verification.json');
  return existsSync(file) ? readJson(file) : { source: release.source, sourceCommit: release.source.commit,
    releaseManifestSha256: sha256(join(directory, 'release.json')), platforms: [] };
}

/** Reject receipts that belong to other candidate bytes or omit the evidence a passed host must record. */
function validateQualification(directory, release, source, env) {
  const evidence = readQualification(directory, release);
  assert(evidence.sourceCommit === env.GITHUB_SHA && /^[a-f0-9]{40}$/.test(evidence.sourceCommit), 'Verification is not for this release commit');
  validateReleaseSource(evidence.source, source.version, source.commit);
  assert(evidence.source.pullRequest === source.pullRequest, 'Verification belongs to a different release PR');
  assert(evidence.releaseManifestSha256 === sha256(join(directory, 'release.json')), 'Verification belongs to different release bytes');
  const adapterSha256 = sha256(join(directory, tarballName({ name: kitPackageName, version: release.version })));
  assert(Array.isArray(evidence.platforms) && evidence.platforms.every(record => release.platforms.includes(record.platform))
    && new Set(evidence.platforms.map(record => record.platform)).size === evidence.platforms.length, 'Unknown or duplicate host qualification');
  for (const platform of release.platforms) {
    const record = evidence.platforms.find((entry) => entry.platform === platform);
    if (!record) continue;
    validateReleaseSource(record.source, source.version, source.commit);
    assert(record.source.pullRequest === source.pullRequest, `Host receipt belongs to a different release PR: ${platform}`);
    assert(record.sourceCommit === source.commit && record.releaseManifestSha256 === evidence.releaseManifestSha256,
      `Host receipt belongs to different candidate bytes: ${platform}`);
    assert(record.passed === true || record.passed === false, `Invalid qualification status: ${platform}`);
    if (!record.passed) continue;
    assert(record.nativeInstalled === (platform !== 'wasm') && record.wasmInstalled === (platform === 'wasm'),
      `Missing native/WASM installed conversion evidence: ${platform}`);
    const conversion = record[platform === 'wasm' ? 'wasm' : 'native'];
    assert(conversion?.installScripts === true && conversion.compilerFreeInstall === true
      && conversion.optionalDependenciesPreserved === true, `Missing normal compiler-free installation evidence: ${platform}`);
    assert(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].every(format => conversion?.formats?.[format]?.backend === (platform === 'wasm' ? 'wasm' : 'native')
      && conversion.formats[format].pdfBytes > 100), `Missing Office format conversion evidence: ${platform}`);
    assertRenderingEvidence(conversion?.rendering, platform === 'wasm' ? 'wasm' : 'native');
    assertRenderingEvidence(conversion?.cliRendering, platform === 'wasm' ? 'wasm' : 'native');
    assert(conversion?.adapter?.sha256 === adapterSha256,
      `Verification belongs to different adapter bytes: ${platform}`);
    assert(conversion?.embeddedGraphics?.pdfInEmf === true,
      `Missing embedded PDF graphic conversion evidence: ${platform}`);
    // Only frame-forwarding SDK platforms ship SDK prebuilds; Linux engines qualify without one.
    if (frameForwardingTargets.includes(platform)) {
      const sdk = conversion.frameForwarding;
      assert(sdk?.version === release.version && sdk.protocolVersion === 2 && sdk.sourceCommit === source.commit
        && JSON.stringify(sdk.capabilities) === JSON.stringify(frameForwardingCapabilities)
        && sdk.lifecycle === true && sdk.typescriptConsumer === true && sdk.officeEnginesInstalled === 0
        && sdk.target === platform && /^[a-f0-9]{64}$/.test(sdk.sha256 ?? ''), `Missing installed frame-forwarding evidence: ${platform}`);
    }
    if (supportsNativePreview(release.packages.find(record => record.platform === platform))) {
      assert(conversion.backgroundPreview === true, `Missing independent background slide evidence: ${platform}`);
      assert(conversion.hiddenAnnotations === true, `Missing hidden annotation input and preservation evidence: ${platform}`);
    }
  }
}

/**
 * Check the candidate before any upload. GitHub publication also checks its
 * verification receipts; npm publication does not read them.
 * @param directory - Release candidate directory.
 * @param env - Workflow environment naming the release tag and source commit.
 * @param options - Destination determines whether the transfer envelope itself is published.
 * @returns the verified release manifest.
 */
export function validatePublication(directory, env = process.env, { target = 'github' } = {}) {
  assert(['github', 'npm'].includes(target), 'Unsupported publication target');
  const release = readJson(join(directory, 'release.json'));
  assert(release.schemaVersion === 1, 'Unsupported release manifest');
  const source = validateReleaseSource(release.source, release.version, env.GITHUB_SHA);
  assert(env.GITHUB_REF === `refs/tags/${source.tag}`,
    `Publication requires the matching release tag ${source.tag}; found ${env.GITHUB_REF ?? '(unset)'}`);
  assert(JSON.stringify([...release.platforms].sort()) === JSON.stringify(releaseTargets([]).sort()), 'Publication requires every declared release platform; a partial or development-target pack cannot be published');
  const expected = release.platforms.map((platform) => `${enginePrefix}-${platform}`);
  assert(JSON.stringify(release.packages.map((record) => record.name)) === JSON.stringify(expected), 'Release package order is incomplete or names an undeclared package');
  for (const [index, record] of release.packages.entries()) {
    assert(record.platform === release.platforms[index], 'Release platform differs from the canonical engine asset');
    verifyEngineArchiveRecord(record);
    if (record.registry) {
      assert(record.version !== release.version, 'A new family engine cannot be retained');
      continue;
    }
    assert(statSync(join(directory, record.file), { throwIfNoEntry: false })?.size === record.bytes && sha256(join(directory, record.file)) === record.sha256, `Invalid release tarball: ${record.file}`);
  }
  if (target === 'github') validateQualification(directory, release, source, env);
  auditReleaseCandidate(directory, release, undefined, { target });
  const adapter = candidateAdapter(directory, release);
  // WASM is released beside the native engines but consumers install it explicitly; the adapter names only natives.
  const nativeRecords = release.packages.filter(record => record.platform !== 'wasm');
  assert(JSON.stringify(Object.keys(adapter.optionalDependencies ?? {}).sort()) === JSON.stringify([...nativeRecords.map(record => record.name), 'koffi'].sort()), 'Candidate adapter engine matrix differs');
  assert(adapter.optionalDependencies.koffi === '3.1.1' && adapter.dependencies?.koffi === undefined, 'Candidate adapter must keep Windows Koffi optional');
  assert(adapter.dependencies?.[wasmName] === undefined && adapter.optionalDependencies[wasmName] === undefined, 'Candidate adapter must not depend on the WASM engine');
  for (const record of nativeRecords)
    assert(adapter.optionalDependencies[record.name] === record.version, `Candidate adapter engine version differs: ${record.name}`);
  return release;
}

/**
 * Asset names one verified candidate publishes. Engine tarballs come first so a
 * reader lists the engines before the receipts that describe them.
 * @param release - Verified release manifest.
 * @returns every asset name in upload order.
 */
export function publicationAssets(release) {
  return [...release.packages.filter(record => !record.registry).map((record) => record.file), tarballName({ name: kitPackageName, version: release.version }), 'artifact-manifest.json', 'SHA256SUMS', 'release.json', 'verification.json'];
}

/**
 * Write the checksum list and artifact manifest that reviewers and installers
 * verify a download against.
 * @param directory - Release candidate directory.
 * @param release - Verified release manifest.
 * @param repository - GitHub repository owning the release.
 * @returns the written artifact manifest.
 */
export function writePublicationIndex(directory, release, repository) {
  const packages = release.packages.map((record) => {
    if (record.registry) { verifyEngineArchiveRecord(record); return record; }
    const file = join(directory, record.file);
    assert(sha256(file) === record.sha256, `Invalid release tarball: ${record.file}`);
    return { name: record.name, version: record.version, platform: record.platform, file: record.file, sha256: record.sha256, bytes: statSync(file).size, install: record.install };
  });
  const source = { ...release.source,
    releaseManifestSha256: sha256(join(directory, 'release.json')), verificationSha256: sha256(join(directory, 'verification.json')) };
  const adapterManifest = candidateAdapter(directory, release);
  const adapterFile = tarballName(adapterManifest);
  const adapter = { name: adapterManifest.name, version: adapterManifest.version, file: adapterFile, sha256: sha256(join(directory, adapterFile)), bytes: statSync(join(directory, adapterFile)).size };
  const manifest = { adapter, repository, tag: release.source.tag, version: release.version, source, packages };
  writeFileSync(join(directory, 'artifact-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(directory, 'SHA256SUMS'), `${[...packages.filter(record => !record.registry), adapter].map((record) => `${record.sha256}  ${record.file}`).join('\n')}\n`);
  return manifest;
}

/**
 * Write release notes listing the assets a reader verifies.
 * @param work - Scratch directory that receives the notes file.
 * @param manifest - Artifact manifest the notes describe.
 * @returns the notes file path.
 */
export function writeReleaseNotes(work, manifest) {
  const rows = [...manifest.packages, { ...manifest.adapter, platform: 'Node API' }].map((record) =>
    `| \`${record.platform}\` | \`${record.name}\`${record.registry ? ' (existing npm dependency)' : ''} | ${record.registry?.bytes ?? record.bytes} | \`${record.registry?.sha256 ?? record.sha256}\` |`);
  const file = join(work, 'release-notes.md');
  writeFileSync(file, [
    'Standalone Office-to-PDF conversion for Node.js: DOC, DOCX, XLS, XLSX, PPT and PPTX. Compatible installed native engines take priority; other hosts use the portable WASM package. npm staging includes only engines with successful installed qualification.',
    '',
    `Source: [${manifest.source.repository}@${manifest.source.commit}](https://github.com/${manifest.source.repository}/tree/${manifest.source.commit}). GitHub downloads require repository access. npm distribution uses standard .tgz packages; conversion runs without network access.`,
    ...(manifest.source.pullRequest ? [`Candidate PR: [#${manifest.source.pullRequest}](https://github.com/${manifest.source.repository}/pull/${manifest.source.pullRequest}). This prerelease is qualified at the exact source commit above.`] : []),
    '',
    '| Platform | Package | Bytes | SHA-256 |',
    '| --- | --- | ---: | --- |',
    ...rows,
    '',
    '`artifact-manifest.json` records every published asset and `SHA256SUMS` verifies a download. The Node API and all declared prebuilt engines belong to this verified candidate. Engine archives retain their matching source recipes and license notices.',
    '',
  ].join('\n'));
  return file;
}

function gh(args, capture) {
  const result = spawnSync('gh', args, { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (result.error) throw result.error;
  return result;
}

/** Existing assets keyed by name, or undefined when the tag carries no release yet. */
function publishedAssets(repository, tag, run) {
  const result = run(['api', `repos/${repository}/releases/tags/${tag}`], true);
  if (result.status !== 0) {
    if (/\bHTTP 404\b/.test(result.stderr ?? '')) return undefined;
    throw new Error(`Cannot inspect the existing GitHub Release: ${result.stderr ?? 'unknown GitHub CLI failure'}`);
  }
  const { assets, draft, prerelease, tag_name } = JSON.parse(result.stdout);
  assert(tag_name === tag, 'Existing release tag differs');
  return { assets: new Map(assets.map((asset) => [asset.name, asset])), draft, prerelease };
}

/**
 * Create or complete the reviewed release. Assets already carrying the same
 * bytes stay untouched; a same-named asset with different bytes fails before
 * any upload.
 * @param directory - Release candidate directory holding verified tarballs.
 * @param options - Repository, notes file, workflow environment, and GitHub CLI runner.
 * @returns the release tag and the published asset names.
 */
export function publishRelease(directory, { repository = releaseRepository, notesFile, env = process.env, run = gh } = {}) {
  assert(repository === releaseRepository, `Invalid GitHub repository: expected ${releaseRepository}`);
  const release = validatePublication(directory, env);
  const tag = release.source.tag;
  const manifest = writePublicationIndex(directory, release, repository);
  const assets = publicationAssets(release);
  const access = run(['api', `repos/${repository}`], true);
  assert(access.status === 0, `Cannot inspect release repository access: ${access.stderr ?? 'GitHub CLI error'}`);
  const destination = JSON.parse(access.stdout);
  assert(destination.full_name === repository && destination.visibility === 'internal' && destination.permissions?.push === true,
    'Publication requires write access to the internal engine repository');
  const published = publishedAssets(repository, tag, run);
  assert(published === undefined || published.prerelease === release.version.includes('-'), 'Existing release prerelease status differs');
  for (const file of assets) {
    const found = published?.assets.get(file);
    if (found === undefined) continue;
    const local = join(directory, file);
    assert(found.size === statSync(local).size, `The ${tag} release already carries different ${file} bytes`);
    assert(typeof found.digest === 'string', `GitHub has no checksum for existing release asset ${file}`);
    assert(found.digest === `sha256:${sha256(local)}`, `The ${tag} release already carries different ${file} bytes`);
  }
  if (published === undefined) assert(typeof notesFile === 'string' && notesFile.length > 0, 'Creating the release requires release notes');
  verifyReleaseSourceTag(repository, tag, manifest.source, run);
  const missing = assets.filter((file) => published?.assets.get(file) === undefined);
  if (missing.length !== 0) {
    const paths = missing.map((file) => join(directory, file));
    const result = published === undefined
      ? run(['release', 'create', tag, '--repo', repository, '--verify-tag', '--title', `LibreOffice Kit ${release.version}`, '--notes-file', notesFile, '--draft', ...(release.version.includes('-') ? ['--prerelease'] : []), ...paths])
      : run(['release', 'upload', tag, '--repo', repository, ...paths]);
    assert(result.status === 0, `Publication failed for ${tag}; the remaining assets were not uploaded`);
  }
  if (published === undefined || published.draft) {
    const result = run(['release', 'edit', tag, '--repo', repository, '--draft=false', '--latest=false']);
    assert(result.status === 0, `Could not publish the uploaded ${tag} draft`);
  }
  return { tag, assets, manifest };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const directory = resolve(args[0] && !args[0].startsWith('--') ? args.shift() : join(root, '.release/npm'));
  assert(args.length === 1 && ['--publish', '--validate-only'].includes(args[0]), 'Pass --publish or --validate-only for the verified release');
  const work = mkdtempSync(join(tmpdir(), 'libreoffice-kit-release-'));
  try {
    const repository = releaseRepository;
    const manifest = writePublicationIndex(directory, validatePublication(directory), repository);
    verifyReleaseSourceTag(repository, manifest.tag, manifest.source);
    console.log(JSON.stringify(args[0] === '--validate-only' ? manifest
      : publishRelease(directory, { repository, notesFile: writeReleaseNotes(work, manifest) }), null, 2));
  } finally { rmSync(work, { recursive: true, force: true }); }
}
