/** Install the final Kit tarball outside its checkout before exercising frame-forwarding exports. */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { verifyInstalledFrameForwarding } from './verify-installed.mjs';

const [archive, target] = process.argv.slice(2);
if (!archive || !target) throw new Error('Usage: verify-packed.mjs <kit-tarball> <platform-arch>');
const directory = await mkdtemp(join(tmpdir(), 'kit-native-packed-'));
try {
  await promisify(execFile)(process.platform === 'win32' ? process.execPath : 'npm',
    [...(process.platform === 'win32' ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : []), 'install', '--ignore-scripts', '--omit=optional', '--omit=dev', '--no-audit', '--no-fund', '--package-lock=false', '--prefix', directory, resolve(archive)],
    { cwd: directory, timeout: 120000, windowsHide: true });
  console.log(JSON.stringify(await verifyInstalledFrameForwarding(join(directory, 'node_modules/@deepseek-ai/libreoffice-kit'), target)));
} finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
