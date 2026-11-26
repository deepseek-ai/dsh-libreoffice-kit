import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { releaseSource, requireUnpublishedSource, resolveReleaseSource, validateReleaseSource, verifyReleaseSourceTag } from '../scripts/release-source-tag.mjs';
import { publicRepository, sourceRepository } from '../scripts/platform-matrix.mjs';

function fixture({ version = '0.2.0-alpha4', onMaster = false, annotated = false, draft = true, tag, repository = sourceRepository } = {}) {
  const source = releaseSource(version, '1'.repeat(40), onMaster ? undefined : 72, tag);
  const pr = { number: 72, state: 'open', draft, head: { sha: source.commit, ref: 'codex/candidate', repo: { full_name: sourceRepository } }, base: { repo: { full_name: sourceRepository } } };
  const manifest = { name: '@deepseek-ai/libreoffice-kit', version };
  const release = { id: 12, tag_name: source.tag, draft: false, prerelease: version.includes('-') };
  const calls = [];
  const read = args => {
    calls.push(args);
    assert.equal(args[0], 'api');
    assert.ok(args[1].startsWith(`repos/${repository}/`));
    const path = args[1].slice(`repos/${repository}/`.length);
    let value;
    if (path === `git/ref/tags/${source.tag}`) value = { object: { type: annotated ? 'tag' : 'commit', sha: annotated ? '2'.repeat(40) : source.commit } };
    else if (path === `git/tags/${'2'.repeat(40)}`) value = { object: { type: 'commit', sha: source.commit } };
    else if (path === `contents/packages/entry/package.json?ref=${source.commit}`) value = { encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') };
    else if (path === `compare/${source.commit}...master`) value = { status: onMaster ? 'ahead' : 'behind' };
    else if (path === `commits/${source.commit}/pulls?per_page=100`) value = [pr];
    else if (path === 'pulls/72') value = pr;
    else if (path === `releases/tags/${source.tag}`) value = release;
    else assert.fail(`Unexpected read: ${path}`);
    return { status: 0, stdout: JSON.stringify(value) };
  };
  return { source, pr, manifest, release, calls, read };
}

for (const annotated of [false, true]) test(`${annotated ? 'annotated' : 'lightweight'} stable tags identify a master commit without writes`, () => {
  const f = fixture({ version: '0.2.0', onMaster: true, annotated });
  assert.deepEqual(verifyReleaseSourceTag(sourceRepository, f.source.tag, f.source, f.read), f.source);
  assert.ok(f.calls.every(args => args.length === 2 && args[0] === 'api'));
  assert.equal(f.calls.some(args => args[1].includes('/pulls')), false);
});

for (const draft of [false, true]) test(`${draft ? 'draft' : 'ready'} open same-repository PRs authorize exact prerelease sources`, () => {
  const f = fixture({ draft });
  assert.deepEqual(resolveReleaseSource(sourceRepository, f.source.tag, f.read), f.source);
  assert.deepEqual(verifyReleaseSourceTag(sourceRepository, f.source.tag, f.source, f.read), f.source);
});

test('prerelease candidate revisions preserve the npm version and bind an independent immutable tag', () => {
  const f = fixture({ version: '0.2.0-alpha6', tag: 'libreoffice-kit-v0.2.0-alpha6+candidate.2' });
  assert.deepEqual(verifyReleaseSourceTag(sourceRepository, f.source.tag, f.source, f.read), f.source);
  assert.equal(f.source.version, '0.2.0-alpha6');
  assert.deepEqual(resolveReleaseSource(sourceRepository, f.source.tag, f.read, { uploaded: true }), { ...f.source, releaseId: 12 });
  for (const tag of ['libreoffice-kit-v0.2.0-alpha6+candidate.0', 'libreoffice-kit-v0.2.0-alpha6+candidate.02',
    'libreoffice-kit-v0.2.0-alpha6+candidate.2/other', 'libreoffice-kit-v0.2.0-alpha5+candidate.2'])
    assert.throws(() => releaseSource(f.source.version, f.source.commit, undefined, tag), /tag differs/);
  assert.throws(() => releaseSource('0.2.0', f.source.commit, undefined, 'libreoffice-kit-v0.2.0+candidate.2'), /tag differs/);
});

test('closed, cross-repository and moved PR heads cannot authorize an unpublished candidate', () => {
  for (const change of [
    pr => { pr.state = 'closed'; },
    pr => { pr.head.repo.full_name = 'someone/fork'; },
    pr => { pr.base.repo.full_name = 'someone/fork'; },
    pr => { pr.head.sha = '2'.repeat(40); },
  ]) {
    const f = fixture();
    change(f.pr);
    assert.throws(() => verifyReleaseSourceTag(sourceRepository, f.source.tag, f.source, f.read), /open same-repository PR/);
  }
});

test('merged candidates retain their recorded PR identity without changing release bytes', () => {
  const f = fixture({ onMaster: true });
  f.pr.state = 'closed';
  f.pr.merged_at = '2026-10-08T03:29:01Z';
  const recorded = { ...f.source, pullRequest: f.pr.number };
  assert.deepEqual(resolveReleaseSource(sourceRepository, f.source.tag, f.read), f.source);
  assert.deepEqual(verifyReleaseSourceTag(sourceRepository, f.source.tag, recorded, f.read), recorded);
  assert.deepEqual(resolveReleaseSource(sourceRepository, f.source.tag, f.read, {
    pullRequest: recorded.pullRequest, dispatchRef: 'refs/heads/master', uploaded: true,
  }), { ...recorded, releaseId: 12 });
  assert.throws(() => resolveReleaseSource(sourceRepository, f.source.tag, f.read, {
    pullRequest: recorded.pullRequest, dispatchRef: `refs/heads/${f.pr.head.ref}`, dispatchCommit: f.source.commit,
  }), /exact candidate PR head/);
});

test('merged PR records require master ancestry, the exact head and the same repository', () => {
  for (const change of [
    f => { f.pr.merged_at = null; },
    f => { f.pr.head.sha = '2'.repeat(40); },
    f => { f.pr.head.repo.full_name = 'someone/fork'; },
    f => { f.pr.base.repo.full_name = 'someone/fork'; },
    f => { const read = f.read; f.read = args => args[1].includes('/compare/')
      ? { status: 0, stdout: '{"status":"diverged"}' } : read(args); },
  ]) {
    const f = fixture({ onMaster: true });
    f.pr.state = 'closed';
    f.pr.merged_at = '2026-10-08T03:29:01Z';
    change(f);
    assert.throws(() => verifyReleaseSourceTag(sourceRepository, f.source.tag,
      { ...f.source, pullRequest: f.pr.number }, f.read), /recorded merged PR/);
  }
});

test('stable releases outside master are rejected before inspecting PRs', () => {
  const f = fixture({ version: '0.2.0', onMaster: true });
  const read = args => args[1].includes('/compare/') ? { status: 0, stdout: '{"status":"behind"}' } : f.read(args);
  assert.throws(() => resolveReleaseSource(sourceRepository, f.source.tag, read), /must belong to master/);
  assert.equal(f.calls.some(args => args[1].includes('/pulls')), false);
});

test('candidate dispatch must identify master or the exact recorded PR branch and commit', () => {
  const f = fixture();
  for (const options of [
    { dispatchRef: 'refs/heads/master', dispatchCommit: '9'.repeat(40) },
    { dispatchRef: 'refs/heads/codex/candidate', dispatchCommit: f.source.commit },
  ]) assert.deepEqual(resolveReleaseSource(sourceRepository, f.source.tag, f.read, options), f.source);
  for (const options of [
    { dispatchRef: 'refs/heads/other', dispatchCommit: f.source.commit },
    { dispatchRef: 'refs/heads/codex/candidate', dispatchCommit: '9'.repeat(40) },
    { dispatchRef: `refs/tags/${f.source.tag}`, dispatchCommit: f.source.commit },
  ]) assert.throws(() => resolveReleaseSource(sourceRepository, f.source.tag, f.read, options), /exact candidate PR head/);
});

test('uploaded candidates retain their exact tag and prerelease classification', () => {
  const f = fixture();
  assert.deepEqual(resolveReleaseSource(sourceRepository, f.source.tag, f.read, { uploaded: true }), { ...f.source, releaseId: 12 });
  for (const change of [{ draft: true }, { prerelease: false }, { tag_name: 'libreoffice-kit-v0.2.0-alpha3' }]) {
    const value = fixture();
    Object.assign(value.release, change);
    assert.throws(() => resolveReleaseSource(sourceRepository, value.source.tag, value.read, { uploaded: true }), /Uploaded release identity/);
  }
});

test('tag, version, source commit and recorded PR remain one identity', () => {
  const f = fixture();
  f.manifest.version = '0.2.0-alpha3';
  assert.throws(() => verifyReleaseSourceTag(sourceRepository, f.source.tag, f.source, f.read), /package version differ/);
  const other = fixture();
  for (const source of [
    { ...other.source, commit: '2'.repeat(40) }, { ...other.source, pullRequest: undefined },
    { ...other.source, tag: 'libreoffice-kit-v0.2.0-alpha3' }, { ...other.source, repository: 'another/repository' },
  ]) assert.throws(() => verifyReleaseSourceTag(sourceRepository, other.source.tag, source, other.read), /differs/);
  assert.throws(() => validateReleaseSource(undefined, other.source.version, other.source.commit), /identity differs/);
});

test('the public mirror verifies the same tag on its master and keeps the source identity', () => {
  const f = fixture({ version: '0.2.1', onMaster: true, repository: publicRepository });
  assert.equal(f.source.repository, sourceRepository);
  assert.deepEqual(verifyReleaseSourceTag(publicRepository, f.source.tag, f.source, f.read), f.source);
  assert.deepEqual(resolveReleaseSource(publicRepository, f.source.tag, f.read, { dispatchRef: 'refs/heads/master', uploaded: true }),
    { ...f.source, releaseId: 12 });
  assert.equal(f.calls.some(args => args[1].includes('/pulls')), false);
  const merged = fixture({ onMaster: true, repository: publicRepository });
  const recorded = { ...merged.source, pullRequest: 72 };
  assert.deepEqual(verifyReleaseSourceTag(publicRepository, merged.source.tag, recorded, merged.read), recorded);
  assert.equal(merged.calls.some(args => args[1].includes('/pulls')), false);
  for (const version of ['0.2.1', '0.2.1-alpha1']) {
    const outside = fixture({ version, onMaster: true, repository: publicRepository });
    const read = args => args[1].includes('/compare/') ? { status: 0, stdout: '{"status":"behind"}' } : outside.read(args);
    assert.throws(() => resolveReleaseSource(publicRepository, outside.source.tag, read), /Public mirror release source must belong to its master/);
    assert.equal(outside.calls.some(args => args[1].includes('/pulls')), false);
  }
  assert.throws(() => resolveReleaseSource(publicRepository, f.source.tag, f.read, {
    dispatchRef: 'refs/heads/codex/candidate', dispatchCommit: f.source.commit,
  }), /exact candidate PR head/);
});

test('ambiguous PRs and failed reads never grant publication access', () => {
  const f = fixture();
  assert.throws(() => resolveReleaseSource(sourceRepository, f.source.tag, args => args[1].includes('/pulls?')
    ? { status: 0, stdout: JSON.stringify([f.pr, { ...f.pr, number: 73 }]) } : f.read(args)), /one open/);
  for (const status of [401, 403, 404, 500])
    assert.throws(() => verifyReleaseSourceTag(sourceRepository, f.source.tag, f.source, () => ({ status: 1, stderr: `HTTP ${status}` })), /failed/);
  assert.throws(() => resolveReleaseSource('another/repository', f.source.tag, () => assert.fail('no API access')), /source repository or its public mirror/);
  for (const version of ['0.2.0-alpha..4', '../0.2.0', '0.2.0+metadata', '01.2.0'])
    assert.throws(() => resolveReleaseSource(sourceRepository, `libreoffice-kit-v${version}`, () => assert.fail('no API access')), /exact Kit release tag/);
});

function unpublishedFixture(retained = {}) {
  const source = releaseSource('0.2.0-alpha6', '1'.repeat(40), 63), names = [];
  const read = args => {
    assert.ok(args[1].endsWith(`?ref=${source.commit}`));
    const platform = args[1].match(/packages\/([^/]+)\/package.json/)[1];
    const manifest = { name: `@deepseek-ai/libreoffice-kit${platform === 'entry' ? '' : `-${platform}`}`, version: retained[platform] ?? source.version };
    return { status: 0, stdout: JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') }) };
  };
  return { source, read, names };
}

test('candidate preflight checks all eight source-pinned package versions', () => {
  const f = unpublishedFixture();
  requireUnpublishedSource(f.source, manifest => { f.names.push(manifest.name); return { kind: 'absent' }; }, f.read);
  assert.deepEqual(f.names, ['@deepseek-ai/libreoffice-kit', ...['darwin-arm64', 'darwin-x64', 'linux-arm64-glibc', 'linux-x64-glibc', 'win32-arm64', 'win32-x64', 'wasm'].map(platform => `@deepseek-ai/libreoffice-kit-${platform}`)]);
});

test('retained engine pins must exist while the adapter and new engine versions must be unpublished', () => {
  const f = unpublishedFixture({ 'win32-arm64': '0.1.5' });
  requireUnpublishedSource(f.source, manifest => ({ kind: manifest.version === '0.1.5' ? 'present' : 'absent' }), f.read);
  assert.throws(() => requireUnpublishedSource(f.source, () => ({ kind: 'absent' }), f.read), /Retained engine version is not published/);
  const wrong = unpublishedFixture({ entry: '0.1.5' });
  assert.throws(() => requireUnpublishedSource(wrong.source, () => assert.fail('invalid adapter cannot query npm'), wrong.read), /name or version differs/);
});

test('occupied versions, uncertain registry responses and invalid source metadata stop candidate preflight', () => {
  const f = unpublishedFixture();
  for (const occupied of ['@deepseek-ai/libreoffice-kit', '@deepseek-ai/libreoffice-kit-wasm'])
    assert.throws(() => requireUnpublishedSource(f.source, manifest => ({ kind: manifest.name === occupied ? 'present' : 'absent' }), f.read), /already published/);
  const failure = new Error('Registry unavailable');
  assert.throws(() => requireUnpublishedSource(f.source, () => { throw failure; }, f.read), error => error === failure);
  for (const read of [
    () => ({ status: 1 }),
    () => ({ status: 0, stdout: '{}' }),
    () => ({ status: 0, stdout: JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify({ name: 'wrong', version: f.source.version })).toString('base64') }) }),
  ]) assert.throws(() => requireUnpublishedSource(f.source, () => assert.fail('No registry query for invalid metadata'), read));
});

test('standalone unpublished preflight reaches all eight registry checks without an import-cycle deadlock', t => {
  const f = fixture();
  const directory = mkdtempSync(join(tmpdir(), 'kit-preflight-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [
    `git/ref/tags/${f.source.tag}`, `contents/packages/entry/package.json?ref=${f.source.commit}`,
    `compare/${f.source.commit}...master`, `commits/${f.source.commit}/pulls?per_page=100`,
  ];
  const responses = Object.fromEntries(requests.map(path => {
    const endpoint = `repos/${sourceRepository}/${path}`;
    return [endpoint, f.read(['api', endpoint]).stdout];
  }));
  for (const platform of ['entry', 'darwin-arm64', 'darwin-x64', 'linux-arm64-glibc', 'linux-x64-glibc', 'win32-arm64', 'win32-x64', 'wasm']) {
    const manifest = { name: `@deepseek-ai/libreoffice-kit${platform === 'entry' ? '' : `-${platform}`}`, version: f.source.version };
    responses[`repos/${sourceRepository}/contents/packages/${platform}/package.json?ref=${f.source.commit}`]
      = JSON.stringify({ encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') });
  }
  const calls = join(directory, 'registry.jsonl'), preload = join(directory, 'preload.mjs');
  writeFileSync(preload, String.raw`
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';
const responses = ${JSON.stringify(responses)};
childProcess.spawnSync = (command, args) => {
  if (command === 'gh' && args[0] === 'api' && responses[args[1]])
    return { status: 0, stdout: responses[args[1]], stderr: '' };
  if (command === 'npm' && args[0] === 'view') {
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\n');
    return { status: 1, stdout: JSON.stringify({ error: { code: 'E404' } }), stderr: '' };
  }
  throw new Error('Unexpected preflight command');
};
syncBuiltinESMExports();
`);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
    fileURLToPath(new URL('../scripts/release-source-tag.mjs', import.meta.url)), f.source.tag, '--require-unpublished'],
  { encoding: 'utf8', timeout: 30000, env: { ...process.env, GITHUB_ACTIONS: 'true',
    GITHUB_REF: `refs/heads/${f.pr.head.ref}`, GITHUB_SHA: f.source.commit, GITHUB_OUTPUT: join(directory, 'github-output') } });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), f.source);
  const inspected = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)[1]);
  assert.equal(new Set(inspected).size, 8);
});
