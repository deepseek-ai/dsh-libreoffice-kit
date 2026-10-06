/** Packing preserves the public SDK files and compiled example without needing an Office engine. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildNativeRenderJavaScript } from '../scripts/build-js.mjs';
import { payloadFiles, sdkRoot } from '../scripts/metadata.mjs';
import { verifyInstalledNativeRenderTypes } from '../scripts/verify-installed-types.mjs';

test('a packed SDK exposes its declarations and compiled Direct2D producer outside the checkout', t => {
  const temporary = mkdtempSync(join(tmpdir(), 'kit-render-pack-contract-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true, maxRetries: 3 }));
  buildNativeRenderJavaScript();
  const source = join(temporary, 'source'), installed = join(temporary, 'installed');
  mkdirSync(source); mkdirSync(installed);
  const manifest = JSON.parse(readFileSync(join(sdkRoot, '../entry/package.json'), 'utf8'));
  const exports = Object.fromEntries(Object.entries(manifest.exports).filter(([name]) => name.startsWith('./native-render')));
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version, type: 'module',
    exports, files: manifest.files.filter(file => file.startsWith('native-render/')) }));
  for (const file of payloadFiles) {
    const destination = join(source, 'native-render', file); mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(sdkRoot, file), destination);
  }
  const npm = process.platform === 'win32' ? process.execPath : 'npm';
  const prefix = process.platform === 'win32' ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : [];
  const packed = JSON.parse(execFileSync(npm, [...prefix, 'pack', '--ignore-scripts', '--json', '--pack-destination', temporary],
    { cwd: source, encoding: 'utf8', timeout: 30000, windowsHide: true }))[0];
  const inventory = new Set(packed.files.map(file => file.path));
  for (const file of payloadFiles) assert(inventory.has(`native-render/${file}`), `Packed SDK omitted ${file}`);
  assert(![...inventory].some(file => /\.map$|\/test\//.test(file)));
  execFileSync(npm, [...prefix, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false',
    '--prefix', installed, join(temporary, packed.filename)], { cwd: installed, stdio: 'pipe', timeout: 30000, windowsHide: true });
  const entry = join(installed, 'node_modules/@deepseek-ai/libreoffice-kit');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { NativeFrameDisplay, createNativeFramePainter, createNativeWindowPainter } from '@deepseek-ai/libreoffice-kit/native-render/browser';
    import { createBudget } from '@deepseek-ai/libreoffice-kit/native-render';
    import { createDirect2DProducer } from '@deepseek-ai/libreoffice-kit/native-render/examples/direct2d';
    import { verifyNativeRenderPackage } from '@deepseek-ai/libreoffice-kit/native-render/verify';
    assert.equal(typeof createBudget, 'function'); assert.equal(typeof createDirect2DProducer, 'function');
    assert.equal(typeof verifyNativeRenderPackage, 'function');
    assert(import.meta.resolve('@deepseek-ai/libreoffice-kit/native-render/sdk').endsWith('/native-render/sdk.json'));
    assert.equal(typeof NativeFrameDisplay.create, 'function');
    assert.equal(typeof createNativeFramePainter, 'function');
    assert.equal(typeof createNativeWindowPainter, 'function');
    console.log('exports loaded');
  `], { cwd: entry, encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: '', NODE_OPTIONS: '' } });
  assert.equal(output.trim(), 'exports loaded');
  assert(existsSync(join(entry, 'native-render/examples/direct2d/producer.d.ts')));
  assert.deepEqual(verifyInstalledNativeRenderTypes(entry), { typescriptConsumer: true });
});
