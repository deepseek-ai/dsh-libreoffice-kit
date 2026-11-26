import { renderingEvidenceFixture } from './rendering-evidence-fixture.mjs';
import { releaseSource } from '../scripts/release-source-tag.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import test from 'node:test';
import { npmFixture } from './archive-fixture.mjs';
import { materializeEngineArchive, packEngineArchive } from '../scripts/engine-archive.mjs';
import { prepareNpmRelease } from '../scripts/prepare-npm-release.mjs';
import { engineVersion, enginePrefix, kitManifest, publicRepository, releaseTag, releaseTargets, sourceRepository, tarballName } from '../scripts/platform-matrix.mjs';
import { sha256 } from '../scripts/verify-artifacts.mjs';
import { downloadRegistryArchive, npmRegistry, npmVersionState, publishNpmPackages, publishNpmRelease, validateDistTag, validateNpmPublication } from '../scripts/publish-npm-release.mjs';
import { npmCandidateFiles, npmCandidateSha256 } from '../scripts/npm-publication-plan.mjs';
import { publicationAssets, validatePublication, writePublicationIndex } from '../scripts/release-publish.mjs';
import { prepareRetainedEngines, retainedArchivePath, retainedInstallTar, verifyRegistryEngine } from '../scripts/retained-engines.mjs';

// These small archives test the publication boundary, not real engine qualification.
function fixture(t, changeManifest = manifest => manifest, engineVersions = {}, changeAdapter = manifest => manifest) {
  const directory = mkdtempSync(join(tmpdir(), 'kit-npm-publisher-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const destination = join(directory, 'npm');
  const adapterManifest = changeAdapter({ ...kitManifest(), optionalDependencies: { ...Object.fromEntries(releaseTargets([]).filter(platform => platform !== 'wasm').map(platform => [`${enginePrefix}-${platform}`, engineVersions[platform] ?? engineVersion(platform)])), koffi: '3.1.1' } });
  const version = adapterManifest.version;
  const env = { GITHUB_REF: `refs/tags/${releaseTag(version)}`, GITHUB_SHA: '1'.repeat(40) };
  const platforms = releaseTargets([]);
  const packages = platforms.map((platform, index) => {
    const version = engineVersions[platform] ?? engineVersion(platform);
    const manifest = changeManifest({ name: `${enginePrefix}-${platform}`, version, publishConfig: { access: 'public' },
      repository: adapterManifest.repository }, index);
    const gzip = join(directory, tarballName(manifest));
    writeFileSync(gzip, npmFixture(manifest, { 'package/bin/worker': 'fixture engine' }));
    const record = { name: manifest.name, version, platform, ...packEngineArchive(gzip, directory, manifest) };
    rmSync(gzip);
    return record;
  });
  const source = releaseSource(version, env.GITHUB_SHA);
  const release = { schemaVersion: 1, version, source, platforms, packages, dependencies: [] };
  const save = (file, value) => writeFileSync(join(directory, file), `${JSON.stringify(value)}\n`);
  save('release.json', release);
  const releaseManifestSha256 = sha256(join(directory, 'release.json'));
  const adapterFile = tarballName(adapterManifest);
  writeFileSync(join(directory, adapterFile), npmFixture(adapterManifest, { 'package/lib/index.js': 'export const fixture = true;' }));
  const adapter = { sha256: sha256(join(directory, adapterFile)) };
  save('verification.json', { source, sourceCommit: env.GITHUB_SHA, releaseManifestSha256, platforms: platforms.map(platform => ({
    platform, source, sourceCommit: env.GITHUB_SHA, releaseManifestSha256, nativeInstalled: platform !== 'wasm', wasmInstalled: platform === 'wasm', passed: true,
    [platform === 'wasm' ? 'wasm' : 'native']: { installScripts: true, compilerFreeInstall: true, optionalDependenciesPreserved: true, backgroundPreview: true, hiddenAnnotations: true, adapter, frameForwarding: { version, protocolVersion: 2, capabilities: ['transferable-tx', 'producer-local-handles'], sourceCommit: env.GITHUB_SHA, target: platform, sha256: '4'.repeat(64), lifecycle: true, typescriptConsumer: true, officeEnginesInstalled: 0 }, embeddedGraphics: { pdfInEmf: true },
      rendering: renderingEvidenceFixture(platform === 'wasm' ? 'wasm' : 'native'),
      cliRendering: renderingEvidenceFixture(platform === 'wasm' ? 'wasm' : 'native'),
      formats: Object.fromEntries(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].map(format => [format, { backend: platform === 'wasm' ? 'wasm' : 'native', pdfBytes: 200 }])) },
  })) });
  const publication = prepareNpmRelease(directory, destination, env);
  const savePublication = () => writeFileSync(join(destination, 'npm-publication.json'), `${JSON.stringify(publication)}\n`);
  return { directory, destination, env, release, publication, savePublication };
}

test('npm validation binds every prepared archive to the candidate and keeps engines before the adapter', async t => {
  const { directory, destination, env, publication, release } = fixture(t);
  const validated = await validateNpmPublication(directory, destination, env);
  assert.deepEqual(validated.packages.map(record => record.name), publication.packages.map(record => record.name));
  assert.deepEqual(validated.packages.slice(0, -1).map(record => record.name).filter(name => name.includes('-linux-')).sort(),
    [`${enginePrefix}-linux-arm64-glibc`, `${enginePrefix}-linux-x64-glibc`]);
  assert.equal(validated.packages.at(-1).name, kitManifest().name);
  assert.equal(validated.packages.at(-1).engineInstall, undefined);
  assert.deepEqual(validated.packages[0].engineInstall, { bytes: release.packages[0].install.bytes, sha256: release.packages[0].install.sha256 });
  for (const record of validated.packages) {
    assert.equal(record.integrity, `sha512-${createHash('sha512').update(readFileSync(record.path)).digest('base64')}`);
  }
  const tag = kitManifest().version.includes('-') ? 'next' : 'latest';
  const result = await publishNpmRelease(directory, destination, { env, tag, validateOnly: true, repository: publicRepository,
    run() { assert.fail('validation must not contact npm'); } });
  assert.deepEqual(result, { validated: publication.packages.length, version: kitManifest().version, tag });
});

test('npm validation rejects the wrong source, candidate, inventory, order and archive checksum', async t => {
  const value = fixture(t);
  const { directory, destination, env, publication, savePublication } = value;
  const original = structuredClone(publication);
  for (const [change, message] of [
    [() => { publication.sourceCommit = '2'.repeat(40); }, /different source commit/],
    [() => { publication.releaseManifestSha256 = '2'.repeat(64); }, /different candidate/],
    [() => { publication.packages.pop(); }, /every candidate package/],
    [() => { publication.packages.reverse(); }, /identity or canonical order/],
    [() => { publication.packages[0].file = '../wrong.tgz'; }, /identity or canonical order/],
    [() => { publication.packages[0].sha256 = '2'.repeat(64); }, /checksum mismatch/],
  ]) {
    Object.assign(publication, structuredClone(original));
    change();
    savePublication();
    await assert.rejects(validateNpmPublication(directory, destination, env), message);
  }
  Object.assign(publication, original);
  savePublication();
  writeFileSync(join(destination, 'publish-order.txt'), `${publication.packages.toReversed().map(record => record.file).join('\n')}\n`);
  await assert.rejects(validateNpmPublication(directory, destination, env), /publish order/);
});

test('a rehashed replacement npm engine still fails the candidate inner-tar comparison', async t => {
  const { directory, destination, env, publication, savePublication } = fixture(t);
  const record = publication.packages[0];
  const file = join(destination, record.file);
  writeFileSync(file, npmFixture({ name: record.name, version: record.version }, { 'package/bin/worker': 'different engine' }));
  record.bytes = statSync(file).size;
  record.sha256 = sha256(file);
  savePublication();
  await assert.rejects(validateNpmPublication(directory, destination, env), /candidate installation tar|candidate engine tar size/);
});

test('a rehashed replacement Node API still fails the candidate archive comparison', async t => {
  const { directory, destination, env, publication, savePublication } = fixture(t);
  const record = publication.packages.at(-1);
  const file = join(destination, record.file);
  writeFileSync(file, npmFixture(kitManifest(), { 'package/lib/index.js': 'different API' }));
  record.bytes = statSync(file).size;
  record.sha256 = sha256(file);
  savePublication();
  await assert.rejects(validateNpmPublication(directory, destination, env), /Node API differs/);
});

test('npm validation rejects private archives, alternate registries and an unrelated repository', async t => {
  for (const [change, message] of [
    [manifest => ({ ...manifest, private: true }), /permit public publication/],
    [manifest => ({ ...manifest, publishConfig: { access: 'public', registry: 'https://example.com/' } }), /unexpected publication registry/],
    [manifest => ({ ...manifest, repository: 'https://github.com/example/another' }), /match the public package repository/],
  ]) {
    const { directory, destination, env } = fixture(t, (manifest, index) => index === 0 ? change(manifest) : manifest);
    await assert.rejects(validateNpmPublication(directory, destination, env), message);
  }
});

test('npm validation requires the family to name the public mirror that publishes it', async t => {
  const internal = { type: 'git', url: 'https://github.com/deepseek-harness/libreoffice-kit' };
  const { directory, destination, env } = fixture(t, manifest => ({ ...manifest, repository: internal }), {}, manifest => ({ ...manifest, repository: internal }));
  await assert.rejects(validateNpmPublication(directory, destination, env), /name the public mirror/);
  assert.equal(kitManifest().repository.url, `https://github.com/${publicRepository}`);
});

test('the npm candidate digest binds the manifest, every attached engine and the Node API in order', t => {
  const { directory, release } = fixture(t);
  const adapter = tarballName(kitManifest());
  const files = npmCandidateFiles(release);
  assert.deepEqual(files, ['release.json', ...release.packages.map(record => record.file), adapter]);
  const lines = files.map(file => `${sha256(join(directory, file))}  ${file}\n`).join('');
  const digest = npmCandidateSha256(directory, release);
  assert.equal(digest, createHash('sha256').update(lines).digest('hex'));
  for (const file of ['release.json', release.packages[0].file, adapter]) {
    const original = readFileSync(join(directory, file));
    writeFileSync(join(directory, file), Buffer.concat([original, Buffer.from('\n')]));
    assert.notEqual(npmCandidateSha256(directory, release), digest, file);
    writeFileSync(join(directory, file), original);
  }
  assert.equal(npmCandidateSha256(directory, release), digest);
  const retained = { ...release, packages: release.packages.map((record, index) => index === 0 ? { ...record, registry: {} } : record) };
  assert.ok(!npmCandidateFiles(retained).includes(release.packages[0].file));
});

const integrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
const otherIntegrity = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
const family = () => ({ version: '1.0.0', packages: ['engine-a', 'engine-b', 'entry'].map(name => ({ name: `@deepseek-ai/${name}`,
  version: '1.0.0', path: `/temporary/${name}.tgz`, integrity })) });
const absent = () => ({ status: 1, stdout: JSON.stringify({ error: { code: 'E404' } }), stderr: '' });
const present = (value = integrity) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
const failure = code => ({ status: 1, stdout: JSON.stringify({ error: { code, summary: 'diagnostic-redacted-value' } }), stderr: '' });
const quiet = { sleep: async () => {}, log() {}, provenance: true };
const publishRecord = record => ({ name: record.name, version: record.version, integrity: record.integrity });
function publishSuccess(args, publication = family()) {
  assert.equal(args[0], 'publish');
  const record = publication.packages.find(record => record.path === args[1]);
  assert.ok(record);
  return { status: 0, stdout: JSON.stringify({ [record.name]: { id: `${record.name}@${record.version}`, ...publishRecord(record), shasum: '0'.repeat(40) } }) };
}

test('the complete family is preflighted, then published once in engine-first order with provenance', async () => {
  const calls = [];
  const publication = family();
  const result = await publishNpmPackages(publication, { ...quiet, tag: 'latest', run(args) {
    calls.push(args);
    return args[0] === 'view' ? absent() : publishSuccess(args, publication);
  } });
  assert.deepEqual(calls.slice(0, 3).map(args => args[0]), ['view', 'view', 'view']);
  assert.deepEqual(calls.slice(3), publication.packages.map(record => ['publish', record.path, '--ignore-scripts', '--access', 'public',
    '--tag', 'latest', '--registry', npmRegistry, '--provenance=true', '--json']));
  assert.deepEqual(result, { published: 3, skippedPublished: 0, provenance: true, packages: publication.packages.map(publishRecord) });
});

test('the internal repository publishes without provenance and the choice is never implicit', async () => {
  const calls = [];
  const publication = family();
  const result = await publishNpmPackages(publication, { ...quiet, provenance: false, tag: 'latest', run(args) {
    calls.push(args);
    return args[0] === 'view' ? absent() : publishSuccess(args, publication);
  } });
  assert.ok(calls.filter(args => args[0] === 'publish').every(args => args.includes('--provenance=false')));
  assert.deepEqual(result, { published: 3, skippedPublished: 0, provenance: false, packages: publication.packages.map(publishRecord) });
  await assert.rejects(publishNpmPackages(publication, { ...quiet, provenance: undefined, tag: 'latest',
    run() { assert.fail('no registry access without a provenance choice'); } }), /explicit provenance choice/);
});

test('a conflict on the last version rejects before writing any package', async () => {
  let writes = 0;
  await assert.rejects(publishNpmPackages(family(), { ...quiet, tag: 'latest', run(args) {
    if (args[0] === 'publish') writes++;
    return args[1].startsWith('@deepseek-ai/entry@') ? present(otherIntegrity) : absent();
  } }), /already exists with different bytes/);
  assert.equal(writes, 0);
});

test('already published identical versions are skipped without modifying their dist-tags', async () => {
  const calls = [];
  const result = await publishNpmPackages(family(), { ...quiet, tag: 'latest', run(args) {
    calls.push(args);
    return args[0] === 'view' ? (args[1].includes('engine-a@') ? present() : absent()) : publishSuccess(args);
  } });
  assert.deepEqual(result, { published: 2, skippedPublished: 1, provenance: true, packages: family().packages.slice(1).map(publishRecord) });
  assert.deepEqual(calls.filter(args => args[0] === 'publish').map(args => args[1]), ['/temporary/engine-b.tgz', '/temporary/entry.tgz']);
  assert.ok(calls.every(args => ['view', 'publish'].includes(args[0])));
});

test('a fully published family produces no registry writes', async () => {
  const result = await publishNpmPackages(family(), { ...quiet, tag: 'next', run(args) {
    assert.equal(args[0], 'view');
    assert.equal(args[2], 'dist.integrity');
    return present();
  } });
  assert.deepEqual(result, { published: 0, skippedPublished: 3, provenance: true, packages: [] });
});

test('preview releases skip identical published macOS packages and publish the remaining family', async () => {
  const publication = { version: kitManifest().version, packages: [...releaseTargets([]).map(platform => ({
    name: `${enginePrefix}-${platform}`, version: engineVersion(platform), path: `/temporary/${platform}.tgz`, integrity,
  })), { name: kitManifest().name, version: kitManifest().version, path: '/temporary/entry.tgz', integrity }] };
  const writes = [];
  const result = await publishNpmPackages(publication, { ...quiet, tag: 'next', run(args) {
    if (args[0] === 'view') return args[1].includes('-darwin-') ? present() : absent();
    writes.push(args[1]);
    return publishSuccess(args, publication);
  } });
  const remaining = releaseTargets([]).filter(platform => !platform.startsWith('darwin-'));
  assert.deepEqual(writes, [...remaining.map(platform => `/temporary/${platform}.tgz`), '/temporary/entry.tgz']);
  assert.equal(result.published, remaining.length + 1);
  assert.equal(result.skippedPublished, 2);
});

test('already published WASM is retained while new native engines and the adapter are published', async () => {
  const publication = { version: kitManifest().version, packages: [...releaseTargets([]).map(platform => ({
    name: `${enginePrefix}-${platform}`, version: platform === 'wasm' ? '0.0.0-retained' : engineVersion(platform), path: `/temporary/${platform}.tgz`, integrity,
  })), { name: kitManifest().name, version: kitManifest().version, path: '/temporary/entry.tgz', integrity }] };
  const writes = [];
  const result = await publishNpmPackages(publication, { ...quiet, tag: 'next', run(args) {
    if (args[0] === 'view') return args[1] === `${enginePrefix}-wasm@0.0.0-retained` ? present() : absent();
    writes.push(args[1]);
    return publishSuccess(args, publication);
  } });
  assert.deepEqual(writes, [...releaseTargets([]).filter(platform => platform !== 'wasm').map(platform => `/temporary/${platform}.tgz`), '/temporary/entry.tgz']);
  assert.equal(result.published, releaseTargets([]).length);
  assert.equal(result.skippedPublished, 1);
});

test('only an explicit npm 404 establishes absence; authentication and transport failures stop', () => {
  const record = family().packages[0];
  assert.deepEqual(npmVersionState(record, absent), { kind: 'absent' });
  for (const code of ['E401', 'E403', 'E429', 'E503', 'ETIMEDOUT']) {
    assert.throws(() => npmVersionState(record, () => failure(code)), error => error.message.includes(code) && !error.message.includes('diagnostic-redacted-value'));
  }
  assert.throws(() => npmVersionState(record, () => ({ status: 1, stderr: 'Some text mentioned E404 but no registry response' })), /UNKNOWN/);
  assert.throws(() => npmVersionState(record, () => ({ status: 0, stdout: '""' })), /invalid integrity/);
});

test('uploads are spaced and never inferred from a public registry read', async () => {
  const publication = family();
  const sleeps = [];
  const logs = [];
  let writes = 0;
  let reads = 0;
  const result = await publishNpmPackages(publication, { log: line => logs.push(line), tag: 'next', provenance: true, sleep: async ms => { sleeps.push(ms); }, run(args) {
    if (args[0] === 'view') { assert.equal(writes, 0); reads++; return absent(); }
    writes++;
    return publishSuccess(args, publication);
  } });
  assert.equal(writes, 3);
  assert.equal(reads, 3);
  assert.deepEqual(sleeps, [2_000, 2_000]);
  assert.deepEqual(result, { published: 3, skippedPublished: 0, provenance: true, packages: publication.packages.map(publishRecord) });
  assert.ok(logs.every(line => line.includes('published with provenance under the next dist-tag')));
});

test('publish failures never retry within a run and report a redacted error code', async () => {
  for (const code of ['E403', 'E409', 'E503', 'ETIMEDOUT', 'ECONNRESET']) {
    const publication = family();
    publication.packages = publication.packages.slice(0, 1);
    let writes = 0;
    await assert.rejects(publishNpmPackages(publication, { ...quiet, tag: 'latest', run(args) {
      if (args[0] === 'view') { assert.equal(writes, 0); return absent(); }
      assert.equal(args[0], 'publish');
      writes++;
      return failure(code);
    } }), error => error.message.includes(code) && error.message.includes('rerunning the workflow skips versions that already carry these bytes')
      && !error.message.includes('diagnostic-redacted-value'));
    assert.equal(writes, 1);
  }
});

test('a successful publish response requires a package-specific receipt for the validated bytes and never prints raw diagnostics', async () => {
  const publication = family();
  publication.packages = publication.packages.slice(0, 1);
  const record = publication.packages[0];
  for (const stdout of ['diagnostic-redacted-value', JSON.stringify(publishRecord(record)),
    JSON.stringify({ [record.name]: { ...publishRecord(record), integrity: otherIntegrity } }),
    JSON.stringify({ [record.name]: { ...publishRecord(record), version: '2.0.0' } })]) {
    let writes = 0;
    await assert.rejects(publishNpmPackages(publication, { ...quiet, tag: 'latest', run(args) {
      if (args[0] === 'view') { assert.equal(writes, 0); return absent(); }
      writes++;
      return { status: 0, stdout };
    } }), error => error.message.includes('without a receipt for the validated bytes') && !error.message.includes('diagnostic-redacted-value'));
    assert.equal(writes, 1);
  }
});

test('a partial publication stops before the remaining packages and a rerun skips what landed', async () => {
  const publication = family();
  const logs = [];
  const registry = new Map();
  let writes = 0;
  const run = args => {
    if (args[0] === 'view') return registry.has(args[1]) ? present(registry.get(args[1])) : absent();
    writes++;
    if (writes === 2) return failure('E503');
    const record = publication.packages.find(record => record.path === args[1]);
    registry.set(`${record.name}@${record.version}`, record.integrity);
    return publishSuccess(args, publication);
  };
  await assert.rejects(publishNpmPackages(publication, { ...quiet, log: line => logs.push(line), tag: 'latest', run }), /E503/);
  assert.equal(writes, 2);
  assert.equal(logs.length, 1);
  const result = await publishNpmPackages(publication, { ...quiet, tag: 'latest', run });
  assert.deepEqual(result, { published: 2, skippedPublished: 1, provenance: true, packages: publication.packages.slice(1).map(publishRecord) });
});

test('dist-tags are explicit and prereleases never advance latest', () => {
  assert.doesNotThrow(() => validateDistTag('1.0.0', 'latest'));
  assert.doesNotThrow(() => validateDistTag('1.0.0-beta.1', 'next'));
  assert.throws(() => validateDistTag('1.0.0-beta.1', 'latest'), /prerelease/);
  for (const tag of [undefined, 'beta', '--tag=latest']) assert.throws(() => validateDistTag('1.0.0', tag), /--tag latest or --tag next/);
});

function gzipVariant() {
  const publication = family();
  const record = publication.packages[1];
  const inner = gunzipSync(npmFixture({ name: record.name, version: record.version }, { 'package/bin/worker': 'fixture engine bytes\n'.repeat(20_000) }));
  const local = gzipSync(inner, { level: 1 });
  const remote = gzipSync(inner, { level: 9 });
  const integrityOf = bytes => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  record.integrity = integrityOf(local);
  record.engineInstall = { bytes: inner.length, sha256: createHash('sha256').update(inner).digest('hex') };
  assert.notEqual(record.integrity, integrityOf(remote));
  return { publication, record, inner, remote, integrityOf };
}

test('gzip-only engine differences are skipped after the registry digest and candidate tar match', async () => {
  const { publication, record, remote, integrityOf } = gzipVariant();
  const calls = [];
  const logs = [];
  let temporary;
  let downloaded = false;
  const result = await publishNpmPackages(publication, { ...quiet, tag: 'latest', log: line => logs.push(line), run(args) {
    calls.push(args);
    if (args[0] === 'publish') { assert.equal(downloaded, true); return publishSuccess(args, publication); }
    if (!args[1].startsWith(`${record.name}@`)) return absent();
    return args[2] === 'dist.tarball' ? { status: 0, stdout: JSON.stringify(`${npmRegistry}engine.tgz`) } : present(integrityOf(remote));
  }, download: async (url, file, maximumBytes) => {
    assert.equal(url, `${npmRegistry}engine.tgz`);
    assert.ok(remote.length < maximumBytes);
    temporary = file;
    writeFileSync(file, remote);
    downloaded = true;
  } });
  assert.deepEqual(result, { published: 2, skippedPublished: 1, provenance: true, packages: [publication.packages[0], publication.packages[2]].map(publishRecord) });
  assert.equal(existsSync(temporary), false);
  assert.equal(calls.filter(args => args[0] === 'publish').length, 2);
  assert.ok(logs.some(line => line.includes('identical candidate engine tar (gzip differs)')));
});

test('registry digest and exact inner-tar conflicts are rejected before any write', async () => {
  for (const failureKind of ['registry', 'inner', 'size', 'privacy']) {
    const { publication, record, inner, remote, integrityOf } = gzipVariant();
    let bytes = remote;
    if (failureKind === 'inner') {
      const changed = Buffer.from(inner);
      changed[1100] ^= 1;
      bytes = gzipSync(changed);
    } else if (failureKind === 'size') bytes = gzipSync(Buffer.concat([inner, Buffer.alloc(512)]));
    else if (failureKind === 'privacy') {
      const header = Buffer.from(remote.subarray(0, 10));
      header[3] |= 8; // FNAME metadata is forbidden, even when the inner tar is identical.
      bytes = Buffer.concat([header, Buffer.from('filename\0'), remote.subarray(10)]);
    }
    let writes = 0;
    let temporary;
    await assert.rejects(publishNpmPackages(publication, { ...quiet, tag: 'latest', run(args) {
      if (args[0] === 'publish') { writes++; return publishSuccess(args, publication); }
      if (!args[1].startsWith(`${record.name}@`)) return absent();
      return args[2] === 'dist.tarball' ? { status: 0, stdout: JSON.stringify(`${npmRegistry}engine.tgz`) }
        : present(failureKind === 'registry' ? otherIntegrity : integrityOf(bytes));
    }, download: async (url, file) => { temporary = file; writeFileSync(file, bytes); } }),
    /disagrees with registry integrity|different candidate installation bytes|candidate engine tar size|privacy check failed/);
    assert.equal(writes, 0);
    assert.equal(existsSync(temporary), false);
  }
});

test('alternate-host and credential-bearing registry URLs cannot start an engine download', async () => {
  for (const url of ['https://example.com/engine.tgz', 'http://registry.npmjs.org/engine.tgz', 'https://user:password@registry.npmjs.org/engine.tgz']) {
    const { publication, record, remote, integrityOf } = gzipVariant();
    await assert.rejects(publishNpmPackages(publication, { ...quiet, tag: 'latest', run(args) {
      assert.equal(args[0], 'view');
      if (!args[1].startsWith(`${record.name}@`)) return absent();
      return args[2] === 'dist.tarball' ? { status: 0, stdout: JSON.stringify(url) } : present(integrityOf(remote));
    }, download: async () => { assert.fail('untrusted URLs must not download'); } }), /unexpected engine archive URL/);
  }
});

test('engine downloads bound both declared and streamed bytes, and never follow redirects', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'kit-npm-download-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [index, response] of [
    new Response(Buffer.alloc(20), { headers: { 'content-length': '20' } }),
    new Response(Buffer.alloc(20)),
    new Response(null, { status: 302, headers: { location: 'https://example.com/' } }),
  ].entries()) {
    await assert.rejects(downloadRegistryArchive(`${npmRegistry}engine.tgz`, join(directory, `${index}.tgz`), 10, async (url, options) => {
      assert.equal(options.redirect, 'error');
      return response;
    }), /within its size limit/);
  }
  const file = join(directory, 'good.tgz');
  await downloadRegistryArchive(`${npmRegistry}engine.tgz`, file, 10, async () => new Response(Buffer.from('bounded')));
  assert.equal(readFileSync(file, 'utf8'), 'bounded');
});

test('the Node API never accepts a gzip-only equivalence exception', async () => {
  const { publication, record, remote, integrityOf } = gzipVariant();
  delete record.engineInstall;
  await assert.rejects(publishNpmPackages(publication, { ...quiet, tag: 'latest', run(args) {
    assert.equal(args[0], 'view');
    assert.equal(args[2], 'dist.integrity');
    return args[1].startsWith(`${record.name}@`) ? present(integrityOf(remote)) : absent();
  }, download: async () => { assert.fail('only engines may compare inner tar bytes'); } }), /already exists with different bytes/);
});

test('npm publication ignores host qualification and publishes the complete candidate family', async t => {
  const { directory, env, release } = fixture(t);
  const evidence = JSON.parse(readFileSync(join(directory, 'verification.json')));
  evidence.platforms[0].passed = false;
  evidence.platforms[0].sourceCommit = '9'.repeat(40);
  evidence.platforms = evidence.platforms.filter(record => record.platform !== 'darwin-x64');
  writeFileSync(join(directory, 'verification.json'), JSON.stringify(evidence));
  const expected = [...release.packages.map(record => record.name), kitManifest().name];
  const withReceipts = prepareNpmRelease(directory, join(directory, 'with-receipts'), env);
  assert.deepEqual(withReceipts.packages.map(record => record.name), expected);
  rmSync(join(directory, 'verification.json'));
  const destination = join(directory, 'without-receipts');
  const publication = prepareNpmRelease(directory, destination, env);
  assert.deepEqual(publication.packages, withReceipts.packages);
  assert.deepEqual(Object.keys(publication).sort(), ['packages', 'releaseManifestSha256', 'retained', 'schemaVersion', 'source', 'sourceCommit']);
  const validated = await validateNpmPublication(directory, destination, env);
  assert.deepEqual(validated.packages.map(record => record.name), expected);
  assert.deepEqual(validated.packages[0].engineInstall, { bytes: release.packages[0].install.bytes, sha256: release.packages[0].install.sha256 });
  for (const repository of [publicRepository, sourceRepository])
    await assert.rejects(publishNpmRelease(directory, destination, { env, tag: 'next', repository,
      runGithub(args) { throw new Error(`publication reached ${args[1]}`); } }),
    new RegExp(`publication reached repos/${repository}/git/ref/tags/`));
  await assert.rejects(publishNpmRelease(directory, destination, { env, tag: 'next', repository: 'someone/else',
    runGithub() { assert.fail('an unknown repository must not reach GitHub'); } }), /source repository or its public mirror/);
});

test('GitHub publication still rejects receipts for another source or an ambiguous platform inventory', t => {
  const { directory, env } = fixture(t);
  const original = JSON.parse(readFileSync(join(directory, 'verification.json')));
  for (const mutate of [
    evidence => { evidence.platforms[0].passed = false; evidence.platforms[0].sourceCommit = '9'.repeat(40); },
    evidence => { evidence.platforms.push(evidence.platforms[0]); },
    evidence => { evidence.platforms[0].platform = 'unknown'; },
  ]) {
    const evidence = structuredClone(original);
    mutate(evidence);
    writeFileSync(join(directory, 'verification.json'), JSON.stringify(evidence));
    assert.throws(() => validatePublication(directory, env), /different candidate bytes|Unknown or duplicate/);
  }
});

function retainWasmEngine(candidate) {
  const { directory, release } = candidate;
  const index = release.packages.findIndex(record => record.platform === 'wasm');
  const old = release.packages[index];
  const tar = materializeEngineArchive(directory, old, join(directory, 'original-tar'));
  const gzip = gzipSync(readFileSync(tar));
  const registry = { url: `https://registry.npmjs.org/${old.name}/-/libreoffice-kit-wasm-${old.version}.tgz`,
    integrity: `sha512-${createHash('sha512').update(gzip).digest('base64')}`, bytes: gzip.length,
    sha256: createHash('sha256').update(gzip).digest('hex') };
  const record = { name: old.name, version: old.version, platform: old.platform, registry, install: old.install };
  release.packages[index] = record;
  writeFileSync(join(directory, 'release.json'), JSON.stringify(release));
  const evidence = JSON.parse(readFileSync(join(directory, 'verification.json')));
  evidence.releaseManifestSha256 = sha256(join(directory, 'release.json'));
  for (const host of evidence.platforms) host.releaseManifestSha256 = evidence.releaseManifestSha256;
  writeFileSync(join(directory, 'verification.json'), JSON.stringify(evidence));
  rmSync(join(directory, old.file));
  return { record, gzip };
}

test('retained npm engines qualify offline without a release attachment or another publication input', async t => {
  const candidate = fixture(t, undefined, { wasm: '0.1.5' });
  const { directory, release, env } = candidate;
  const { record, gzip } = retainWasmEngine(candidate);
  const urls = [];
  await prepareRetainedEngines(directory, { request: async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'error');
    return new Response(gzip);
  } });
  assert.deepEqual(urls, [record.registry.url]);
  await prepareRetainedEngines(directory, { request() { assert.fail('verified cache must not download again'); } });
  assert.equal(createHash('sha256').update(retainedInstallTar(directory, record)).digest('hex'), record.install.sha256);
  const destination = join(directory, 'retained-publication');
  const publication = prepareNpmRelease(directory, destination, env);
  // Every attached native engine and the adapter; the retained WASM engine stays a registry reference.
  assert.equal(publication.packages.length, releaseTargets([]).length);
  assert.ok(publication.packages.every(item => item.name !== record.name));
  assert.equal(publication.retained[0].name, record.name);
  assert.equal((await validateNpmPublication(directory, destination, env)).packages.length, releaseTargets([]).length);
  assert.ok(publicationAssets(release).every(file => typeof file === 'string' && !file.includes('wasm')));
  writePublicationIndex(directory, release, release.source.repository);
  assert.ok(!readFileSync(join(directory, 'SHA256SUMS'), 'utf8').includes('wasm'));
  const invalid = structuredClone(publication);
  invalid.retained = [];
  writeFileSync(join(destination, 'npm-publication.json'), JSON.stringify(invalid));
  await assert.rejects(validateNpmPublication(directory, destination, env), /retained dependencies differ/);
  writeFileSync(retainedArchivePath(directory, record), 'changed cache');
  await assert.rejects(prepareRetainedEngines(directory), /size or checksum mismatch/);
});

test('retained downloads reject changed bytes and cannot redirect to another registry', async t => {
  const candidate = fixture(t, undefined, { wasm: '0.1.5' });
  const { record, gzip } = retainWasmEngine(candidate);
  for (const registry of [{ ...record.registry, url: 'https://example.com/engine.tgz' }, { ...record.registry, integrity: 'bad' }])
    assert.throws(() => verifyRegistryEngine({ ...record, registry }), /URL or integrity/);
  assert.throws(() => verifyRegistryEngine({ ...record, file: 'engine.tar.xz' }), /release attachment/);
  await assert.rejects(prepareRetainedEngines(candidate.directory, { request: async () => new Response(Buffer.concat([gzip, Buffer.from('extra')])) }), /exceeds its pinned size/);
  assert.equal(existsSync(retainedArchivePath(candidate.directory, record)), false);
  const invalid = Buffer.from(gzip);
  invalid[20] ^= 1;
  await assert.rejects(prepareRetainedEngines(candidate.directory, { request: async () => new Response(invalid) }), /size or checksum mismatch/);
  assert.equal(existsSync(retainedArchivePath(candidate.directory, record)), false);
  mkdirSync(join(candidate.directory, 'retained'), { recursive: true });
  writeFileSync(retainedArchivePath(candidate.directory, record), gzip);
  assert.throws(() => retainedInstallTar(candidate.directory, { ...record, install: { ...record.install, sha256: '0'.repeat(64) } }), /installation tar mismatch/);
  assert.throws(() => retainedInstallTar(candidate.directory, { ...record, registry: { ...record.registry, integrity: `sha512-${'A'.repeat(86)}==` } }), /integrity mismatch/);
});

test('staging uploads the family without approval and persists each matching receipt', async () => {
  const publication = family(), calls = [], receipts = [];
  const result = await publishNpmPackages(publication, { ...quiet, stage: true, tag: 'latest',
    onStaged: async record => { receipts.push(record); },
    run(args) {
      calls.push(args);
      if (args[0] === 'view') return absent();
      assert.deepEqual(args.slice(0, 2), ['stage', 'publish']);
      const record = publication.packages.find(record => record.path === args[2]);
      assert.ok(record);
      assert.equal(receipts.length, calls.length - publication.packages.length - 1);
      return { status: 0, stdout: JSON.stringify({ [record.name]: { ...publishRecord(record),
        stageId: `12345678-1234-1234-1234-${String(receipts.length).padStart(12, '0')}` } }) };
    } });
  assert.equal(result.staged, 3);
  assert.equal(result.published, 0);
  assert.equal(result.skippedPublished, 0);
  assert.deepEqual(result.packages, receipts);
  assert.deepEqual(receipts.map(record => record.name), publication.packages.map(record => record.name));
  assert.ok(calls.every(args => args[0] === 'view' || (args[0] === 'stage' && args[1] === 'publish')));
});

test('staging rejects missing stage IDs and keeps earlier receipts when a later upload fails', async () => {
  for (const fault of ['missing-id', 'denied', 'wrong-integrity']) {
    const publication = family(), receipts = [];
    let uploads = 0;
    await assert.rejects(publishNpmPackages(publication, { ...quiet, stage: true, tag: 'latest',
      onStaged: record => receipts.push(record),
      run(args) {
        if (args[0] === 'view') return absent();
        assert.deepEqual(args.slice(0, 2), ['stage', 'publish']);
        const record = publication.packages[uploads++];
        if (uploads === 2 && fault === 'denied') return failure('E403');
        const receipt = { ...publishRecord(record), stageId: '12345678-1234-1234-1234-123456789012' };
        if (uploads === 2 && fault === 'missing-id') delete receipt.stageId;
        if (uploads === 2 && fault === 'wrong-integrity') receipt.integrity = otherIntegrity;
        return { status: 0, stdout: JSON.stringify({ [record.name]: receipt }) };
      } }), fault === 'denied' ? /E403.*inspect staged receipts/ : fault === 'missing-id' ? /no valid stage ID/ : /without a receipt/);
    assert.equal(uploads, 2);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].name, publication.packages[0].name);
  }
});

test('staging stops before another upload when persisting its receipt fails', async () => {
  let uploads = 0;
  await assert.rejects(publishNpmPackages(family(), { ...quiet, stage: true, tag: 'latest',
    onStaged: async () => { throw new Error('receipt storage failed'); },
    run(args) {
      if (args[0] === 'view') return absent();
      uploads++;
      const record = family().packages[0];
      return { status: 0, stdout: JSON.stringify({ [record.name]: { ...publishRecord(record),
        stageId: '12345678-1234-1234-1234-123456789012' } }) };
    } }), /receipt storage failed/);
  assert.equal(uploads, 1);
});
