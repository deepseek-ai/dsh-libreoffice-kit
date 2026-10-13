/** Packing preserves the public SDK files without needing an Office engine. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildFrameForwardingJavaScript } from '../scripts/build-js.mjs';
import { payloadFiles, sdkRoot } from '../scripts/metadata.mjs';
import { verifyInstalledFrameForwardingTypes } from '../scripts/verify-installed-types.mjs';

test('a packed SDK exposes its declarations and presentation outside the checkout', t => {
  const temporary = mkdtempSync(join(tmpdir(), 'kit-render-pack-contract-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true, maxRetries: 3 }));
  buildFrameForwardingJavaScript();
  const source = join(temporary, 'source'), installed = join(temporary, 'installed');
  mkdirSync(source); mkdirSync(installed);
  const manifest = JSON.parse(readFileSync(join(sdkRoot, '../entry/package.json'), 'utf8'));
  const exports = Object.fromEntries(Object.entries(manifest.exports).filter(([name]) => name.startsWith('./frame-forwarding')));
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version, type: 'module',
    exports, files: manifest.files.filter(file => file.startsWith('frame-forwarding/')) }));
  for (const file of payloadFiles) {
    const destination = join(source, 'frame-forwarding', file); mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(sdkRoot, file), destination);
  }
  const npm = process.platform === 'win32' ? process.execPath : 'npm';
  const prefix = process.platform === 'win32' ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : [];
  const packed = JSON.parse(execFileSync(npm, [...prefix, 'pack', '--ignore-scripts', '--json', '--pack-destination', temporary],
    { cwd: source, encoding: 'utf8', timeout: 30000, windowsHide: true }))[0];
  const inventory = new Set(packed.files.map(file => file.path));
  for (const file of payloadFiles) assert(inventory.has(`frame-forwarding/${file}`), `Packed SDK omitted ${file}`);
  assert(![...inventory].some(file => /\.map$|\/test\//.test(file)));
  execFileSync(npm, [...prefix, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false',
    '--prefix', installed, join(temporary, packed.filename)], { cwd: installed, stdio: 'pipe', timeout: 30000, windowsHide: true });
  const entry = join(installed, 'node_modules/@deepseek-ai/libreoffice-kit');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import * as browser from '@deepseek-ai/libreoffice-kit/frame-forwarding/browser';
    import { FrameForwardingFrameDisplay, createFrameForwardingFramePainter } from '@deepseek-ai/libreoffice-kit/frame-forwarding/browser';
    import { createBudget } from '@deepseek-ai/libreoffice-kit/frame-forwarding';
    import { verifyFrameForwardingPackage } from '@deepseek-ai/libreoffice-kit/frame-forwarding/verify';
    for (const suffix of ['', '/sdk', '/verify', '/browser', '/electron', '/electron/preload'])
      assert.throws(() => import.meta.resolve('@deepseek-ai/libreoffice-kit/native-render' + suffix), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    assert(!Object.keys(browser).some(name => name.includes('Native')));
    assert.equal(typeof createBudget, 'function');
    assert.equal(typeof verifyFrameForwardingPackage, 'function');
    assert(import.meta.resolve('@deepseek-ai/libreoffice-kit/frame-forwarding/sdk').endsWith('/frame-forwarding/sdk.json'));
    assert.equal(typeof FrameForwardingFrameDisplay.create, 'function');
    assert.equal(typeof createFrameForwardingFramePainter, 'function');
    console.log('exports loaded');
  `], { cwd: entry, encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: '', NODE_OPTIONS: '' } });
  assert.equal(output.trim(), 'exports loaded');
  assert.deepEqual(verifyInstalledFrameForwardingTypes(entry), { typescriptConsumer: true });
});
