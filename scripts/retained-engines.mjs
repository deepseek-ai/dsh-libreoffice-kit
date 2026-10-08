/** Resolve published engine dependencies without attaching or publishing them again. */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isMain, readJson, root, tarballName } from './platform-matrix.mjs';
import { assert, regularFile, sha256 } from './verify-artifacts.mjs';

/** Read source-pinned references; fixture repositories may have none. */
export function retainedEngines(repo = root) {
  const file = join(repo, 'retained-engines.json');
  const records = existsSync(file) ? readJson(file) : [];
  assert(Array.isArray(records) && new Set(records.map(record => record.platform)).size === records.length, 'Invalid retained engine inventory');
  for (const record of records) verifyRegistryEngine(record);
  return records;
}

/** Validate the exact public npm URL and both compressed and installation identities. */
export function verifyRegistryEngine(record) {
  assert(/^@deepseek-ai\/libreoffice-kit-[a-z0-9-]+$/.test(record.name)
    && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(record.version), 'Invalid retained engine name or version');
  const registry = record.registry;
  const expected = `https://registry.npmjs.org/${record.name}/-/${record.name.split('/')[1]}-${record.version}.tgz`;
  assert(registry?.url === expected && /^sha512-[A-Za-z0-9+/]{86}==$/.test(registry.integrity), 'Invalid retained npm URL or integrity');
  assert(record.file === undefined && record.bytes === undefined && record.sha256 === undefined, 'Retained engines must not declare a release attachment');
  assert(record.install?.file === tarballName(record).replace(/\.tgz$/, '.tar'), 'Invalid retained engine install filename');
  for (const item of [registry, record.install])
    assert(Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= 1024 ** 3
      && /^[a-f0-9]{64}$/.test(item.sha256), 'Invalid retained engine size or hash');
}

/** Locate a build-time cache file; runtime installation still uses the declared npm dependency. */
export function retainedArchivePath(directory, record) {
  verifyRegistryEngine(record);
  return join(directory, 'retained', tarballName(record));
}

/** Verify the public archive and return its exact installation tar without network access. */
export function retainedInstallTar(directory, record) {
  const file = retainedArchivePath(directory, record);
  regularFile(directory, `retained/${tarballName(record)}`);
  assert(statSync(file).size === record.registry.bytes && sha256(file) === record.registry.sha256, 'Retained npm archive size or checksum mismatch');
  const gzip = readFileSync(file);
  assert(`sha512-${createHash('sha512').update(gzip).digest('base64')}` === record.registry.integrity, 'Retained npm integrity mismatch');
  const tar = gunzipSync(gzip, { maxOutputLength: record.install.bytes });
  assert(tar.length === record.install.bytes && createHash('sha256').update(tar).digest('hex') === record.install.sha256,
    'Retained npm installation tar mismatch');
  return tar;
}

/** Download only source-pinned public npm archives before offline installation or publication audits. */
export async function prepareRetainedEngines(directory, { request = fetch } = {}) {
  const release = readJson(join(directory, 'release.json'));
  const records = release.packages.filter(record => record.registry !== undefined);
  for (const record of records) {
    const file = retainedArchivePath(directory, record);
    assert(record.version !== release.version, 'A new family engine cannot be retained');
    if (!existsSync(file)) {
      mkdirSync(join(directory, 'retained'), { recursive: true });
      const response = await request(record.registry.url, { redirect: 'error', signal: AbortSignal.timeout(900_000) });
      assert(response.ok && response.body, 'Retained npm archive download failed');
      let bytes = 0;
      try {
        await pipeline(Readable.fromWeb(response.body), new Transform({ transform(chunk, encoding, callback) {
          bytes += chunk.length;
          callback(bytes > record.registry.bytes ? new Error('Retained npm archive exceeds its pinned size') : null, chunk);
        } }), createWriteStream(file, { flags: 'wx', mode: 0o600 }));
        retainedInstallTar(directory, record);
      } catch (error) { rmSync(file, { force: true }); throw error; }
    } else retainedInstallTar(directory, record);
  }
  return records.map(({ name, version }) => ({ name, version }));
}

if (isMain(import.meta.url)) {
  assert(process.argv.length === 3, 'Usage: node scripts/retained-engines.mjs <candidate-directory>');
  console.log(JSON.stringify(await prepareRetainedEngines(resolve(process.argv[2]))));
}
