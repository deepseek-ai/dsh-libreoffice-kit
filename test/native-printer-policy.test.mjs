import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { corePatchFiles } from '../engine/native/core-patches.mjs';
import { readCoreSource } from '../engine/core-source.mjs';
import { root } from '../scripts/platform-matrix.mjs';

const patch = 'engine/native/patches/0069-native-virtual-printers.patch';
const signatures = ['static void ImplInitPrnQueueList()', 'OUString Printer::GetDefaultPrinterName()', 'void Printer::updatePrinters()'];

/** Extract whole, unmodified top-level definitions from the pinned Core excerpts. */
function definitions(source) {
  source = source.replaceAll('\r\n', '\n');
  return signatures.map(signature => {
    const start = source.indexOf(`${signature}\n{\n`);
    assert.notEqual(start, -1, `Missing Core definition: ${signature}`);
    const end = source.indexOf('\n}\n', start);
    assert.notEqual(end, -1, `Unclosed Core definition: ${signature}`);
    return source.slice(start, end + 3);
  }).join('\n');
}

function command(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, ...options });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `${file} was terminated`);
  return result;
}

function compile(directory, source) {
  mkdirSync(directory);
  writeFileSync(join(directory, 'printer-policy.inc'), definitions(source));
  copyFileSync(join(root, 'test/fixtures/printer-policy-probe.cxx'), join(directory, 'probe.cxx'));
  const executable = join(directory, process.platform === 'win32' ? 'probe.exe' : 'probe');
  const result = process.platform === 'win32'
    ? command('cl.exe', ['/nologo', '/std:c++17', '/EHsc', 'probe.cxx', '/Fe:probe.exe'], { cwd: directory })
    : command('c++', ['-std=c++17', 'probe.cxx', '-o', executable], { cwd: directory });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return executable;
}

test('native Core avoids system printers without adapter environment flags', t => {
  assert.ok(corePatchFiles().includes(patch), 'The native build must apply the printer patch');
  const original = readFileSync(join(root, 'test/fixtures/core-printer-policy.cxx'), 'utf8');
  assert.ok(original.startsWith(`// LibreOffice Core ${readCoreSource().revision}\n`), 'Refresh the excerpts when the Core pin changes');
  const directory = mkdtempSync(join(tmpdir(), 'libreoffice-printer-policy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const sourcePath = join(directory, 'vcl/source/gdi/print.cxx');
  mkdirSync(dirname(sourcePath), { recursive: true });
  writeFileSync(sourcePath, original);
  const applied = command('git', ['apply', join(root, patch)], { cwd: directory });
  assert.equal(applied.status, 0, applied.stderr);
  const unpatched = compile(join(directory, 'unpatched'), original);
  const patched = compile(join(directory, 'patched'), readFileSync(sourcePath, 'utf8'));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['SAL_DISABLE_PRINTERLIST', 'SAL_DISABLE_DEFAULTPRINTER'].includes(key.toUpperCase())));

  for (const scenario of ['initial', 'default', 'refresh', 'refresh-before-init']) {
    const result = command(patched, [scenario], { env: environment });
    assert.equal(result.status, 0, `${scenario}: ${result.stderr}`);
  }
  for (const scenario of ['initial', 'default', 'refresh']) {
    const result = command(unpatched, [scenario], { env: environment });
    assert.equal(result.status, 17, `The original ${scenario} path must attempt system access`);
    assert.match(result.stderr, /physical queue discovery|system default printer lookup/);
  }
  // The old environment mitigation does not guard Core's explicit refresh path.
  const refresh = command(unpatched, ['refresh'], { env: {
    ...environment, SAL_DISABLE_PRINTERLIST: '1', SAL_DISABLE_DEFAULTPRINTER: '1',
  } });
  assert.equal(refresh.status, 17);
  assert.match(refresh.stderr, /physical queue discovery/);
});
