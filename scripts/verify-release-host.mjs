/** A receipt is emitted only after the host's installed engine converts. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifyPackedInstall } from './verify-packed-install.mjs';
import { hostTarget, isMain, readJson } from './platform-matrix.mjs';
import { assert, sha256 } from './verify-artifacts.mjs';
import { validateReleaseSource } from './release-source-tag.mjs';
import { targets as frameForwardingTargets } from '../packages/frame-forwarding/scripts/metadata.mjs';

/**
 * Installation rehearsal options for one qualified platform. Only frame-forwarding SDK
 * platforms run the SDK lifecycle; other native hosts, such as Linux, ship no SDK prebuild.
 * @param platform - `wasm` or the host's native target.
 * @returns the verifyPackedInstall options.
 */
export function hostQualificationOptions(platform) {
  return platform === 'wasm' ? { wasmOnly: true }
    : { nativeOnly: true, wasmOnly: false, frameForwardingLifecycle: frameForwardingTargets.includes(platform) };
}

if (isMain(import.meta.url)) {
  const directory = resolve(process.argv[2]);
  const platform = process.argv.includes('--wasm-only') ? 'wasm' : hostTarget();
  assert(platform, 'This host has no declared native target');
  const sourceCommit = process.env.GITHUB_SHA;
  assert(/^[a-f0-9]{40}$/.test(sourceCommit ?? ''), 'GITHUB_SHA must identify the candidate source commit');
  const release = readJson(join(directory, 'release.json'));
  const source = validateReleaseSource(release.source, release.version, sourceCommit);
  const conversion = verifyPackedInstall(directory, hostQualificationOptions(platform));
  const wasm = platform === 'wasm' ? conversion : undefined;
  const native = platform === 'wasm' ? undefined : conversion;
  const result = { platform, source, sourceCommit, releaseManifestSha256: sha256(join(directory, 'release.json')),
    nativeInstalled: Boolean(native), wasmInstalled: Boolean(wasm), passed: true, native, wasm };
  mkdirSync(join(directory, 'evidence'), { recursive: true });
  writeFileSync(join(directory, 'evidence', `${platform}.json`), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
}
