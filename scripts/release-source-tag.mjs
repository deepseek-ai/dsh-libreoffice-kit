/** Bind releases to master and retain the verified PR identity of merged candidates. */
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { assert } from './verify-artifacts.mjs';
import { isMain, matchesReleaseTag, publicRepository, releaseTag, sourceRepository } from './platform-matrix.mjs';
import { npmVersionState } from './publish-npm-release.mjs';

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** Immutable source fields carried by the candidate and every qualification receipt. */
export function releaseSource(version, commit, pullRequest, tag = releaseTag(version)) {
  assert(typeof version === 'string' && versionPattern.test(version), 'An exact release version is required');
  assert(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit), 'A full release source commit is required');
  assert(pullRequest === undefined || (Number.isSafeInteger(pullRequest) && pullRequest > 0), 'Invalid release pull request');
  assert(pullRequest === undefined || version.includes('-'), 'Stable releases require master, not a pull request');
  assert(matchesReleaseTag(tag, version), 'Release tag differs from the npm version or valid prerelease candidate revision');
  return { repository: sourceRepository, commit, version, tag, ...(pullRequest === undefined ? {} : { pullRequest }) };
}

/** Reject missing or inconsistent identity fields before processing candidate paths. */
export function validateReleaseSource(source, version, commit) {
  const expected = releaseSource(version, commit, source?.pullRequest, source?.tag);
  assert(source && Object.keys(expected).every(key => source[key] === expected[key]), 'Release source identity differs from the candidate');
  return expected;
}

/** Run read-only GitHub requests; callers never receive authentication diagnostics. */
export function githubReleaseRead(args, capture = true) {
  const result = spawnSync('gh', args, { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  if (result.error) throw new Error('GitHub release request failed', { cause: result.error });
  return result;
}

/**
 * Resolve a tag without executing files from the tagged commit. Prereleases may
 * use an open PR, including a draft. A recorded merged PR remains valid when
 * its exact head belongs to master; stable versions must belong to master.
 * The public mirror carries master commits only, so its tag must identify a
 * master commit and the returned identity still names the source repository.
 * @param repository - Source repository or its public mirror, owning both the tag and release.
 * @param tag - Exact Kit release tag.
 * @param run - Read-only GitHub CLI runner.
 * @param options - Optional recorded PR and workflow dispatch identity.
 * @returns The verified release identity and, for uploaded candidates, release ID.
 */
export function resolveReleaseSource(repository, tag, run = githubReleaseRead, { pullRequest, dispatchRef, dispatchCommit, uploaded = false } = {}) {
  assert(repository === sourceRepository || repository === publicRepository, 'Release source must be the source repository or its public mirror');
  const version = tag?.startsWith('libreoffice-kit-v') ? tag.slice('libreoffice-kit-v'.length).split('+')[0] : '';
  assert(versionPattern.test(version) && matchesReleaseTag(tag, version), 'An exact Kit release tag is required');
  assert(pullRequest === undefined || (Number.isSafeInteger(pullRequest) && pullRequest > 0), 'Invalid release pull request');
  const read = path => {
    const result = run(['api', `repos/${repository}/${path}`], true);
    assert(result.status === 0, 'Read release source failed');
    return JSON.parse(result.stdout);
  };
  let object = read(`git/ref/tags/${tag}`).object;
  if (object?.type === 'tag') object = read(`git/tags/${object.sha}`).object;
  assert(object?.type === 'commit' && /^[a-f0-9]{40}$/.test(object.sha), 'Source tag does not identify a commit');
  const commit = object.sha;
  const packageFile = read(`contents/packages/entry/package.json?ref=${commit}`);
  assert(packageFile.encoding === 'base64' && typeof packageFile.content === 'string', 'Source package metadata is unavailable');
  const manifest = JSON.parse(Buffer.from(packageFile.content, 'base64').toString('utf8'));
  assert(manifest.name === '@deepseek-ai/libreoffice-kit' && manifest.version === version, 'Source tag and package version differ');
  const comparison = read(`compare/${commit}...master`);
  const onMaster = ['ahead', 'identical'].includes(comparison.status);
  const mirror = repository === publicRepository;
  assert(!mirror || onMaster, 'Public mirror release source must belong to its master');
  let selected;
  if (!mirror && (pullRequest !== undefined || !onMaster)) {
    assert(version.includes('-'), 'Stable release source must belong to master');
    const candidates = pullRequest === undefined ? read(`commits/${commit}/pulls?per_page=100`) : [read(`pulls/${pullRequest}`)];
    const matches = candidates.filter(pr => (pr.state === 'open'
      || (pullRequest !== undefined && onMaster && pr.state === 'closed' && typeof pr.merged_at === 'string'))
      && pr.head?.sha === commit
      && pr.head.repo?.full_name === repository && pr.base?.repo?.full_name === repository);
    assert(matches.length === 1, 'Prerelease requires one open same-repository PR or a recorded merged PR on master at the exact source commit');
    selected = matches[0];
  }
  if (dispatchRef !== undefined && dispatchRef !== 'refs/heads/master') {
    assert(selected?.state === 'open' && dispatchRef === `refs/heads/${selected.head.ref}` && dispatchCommit === commit,
      'Candidate workflow must run from master or the exact candidate PR head');
  }
  // The mirror has no pull requests; it retains the PR identity the source repository verified.
  const source = releaseSource(version, commit, mirror ? pullRequest : selected?.number, tag);
  if (!uploaded) return source;
  const release = read(`releases/tags/${tag}`);
  assert(release.tag_name === tag && release.draft === false && release.prerelease === version.includes('-'),
    'Uploaded release identity or prerelease status differs');
  return { ...source, releaseId: release.id };
}

/** Recheck the recorded source and tag immediately before a release mutation. */
export function verifyReleaseSourceTag(repository, tag, source, run = githubReleaseRead) {
  const expected = validateReleaseSource(source, source?.version, source?.commit);
  assert(expected.tag === tag, 'Source tag differs from the verified engine commit');
  const actual = resolveReleaseSource(repository, tag, run, { pullRequest: expected.pullRequest });
  assert(actual.pullRequest === expected.pullRequest && Object.keys(expected).every(key => actual[key] === expected[key]), 'Source tag differs from the verified engine commit');
  return actual;
}

/** Require new versions to be absent and retained engine versions to exist; publication verifies retained bytes. */
export function requireUnpublishedSource(source, inspect, run = githubReleaseRead) {
  const packages = ['entry', 'darwin-arm64', 'darwin-x64', 'linux-arm64-glibc', 'linux-x64-glibc', 'win32-arm64', 'win32-x64', 'wasm'];
  for (const platform of packages) {
    const response = run(['api', `repos/${source.repository}/contents/packages/${platform}/package.json?ref=${source.commit}`], true);
    assert(response.status === 0, 'Read release package metadata failed');
    const file = JSON.parse(response.stdout);
    assert(file.encoding === 'base64' && typeof file.content === 'string', 'Release package metadata is unavailable');
    const manifest = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    const name = `@deepseek-ai/libreoffice-kit${platform === 'entry' ? '' : `-${platform}`}`;
    assert(manifest.name === name && versionPattern.test(manifest.version)
      && (platform !== 'entry' || manifest.version === source.version), 'Release package name or version differs from source');
    const state = inspect(manifest);
    if (manifest.version === source.version) assert(state.kind === 'absent', `Release version is already published: ${name}@${source.version}`);
    else assert(state.kind === 'present', `Retained engine version is not published: ${name}@${manifest.version}`);
  }
}

if (isMain(import.meta.url)) {
  const { values, positionals } = parseArgs({ options: { 'pull-request': { type: 'string' }, uploaded: { type: 'boolean' }, 'require-unpublished': { type: 'boolean' }, repository: { type: 'string', default: sourceRepository } }, allowPositionals: true });
  assert(positionals.length === 1, 'Usage: node scripts/release-source-tag.mjs <tag> [--pull-request <number>] [--uploaded] [--require-unpublished] [--repository <owner/name>]');
  const source = resolveReleaseSource(values.repository, positionals[0], githubReleaseRead, {
    ...(values['pull-request'] === undefined ? {} : { pullRequest: Number(values['pull-request']) }),
    ...(process.env.GITHUB_ACTIONS === 'true' ? { dispatchRef: process.env.GITHUB_REF, dispatchCommit: process.env.GITHUB_SHA } : {}),
    uploaded: values.uploaded,
  });
  if (values['require-unpublished']) {
    requireUnpublishedSource(source, npmVersionState);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    `commit=${source.commit}\nversion=${source.version}\nrelease-id=${source.releaseId ?? ''}\nsource=${JSON.stringify(source)}\n`);
  console.log(JSON.stringify(source));
}
