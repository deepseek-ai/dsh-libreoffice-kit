import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { root } from '../scripts/platform-matrix.mjs';
import { smokeLinuxEngine } from '../scripts/smoke-linux-engine.mjs';

function fixture(t, platform, result) {
  const repo = mkdtempSync(join(tmpdir(), 'kit smoke fixture '));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const pkg = join(repo, 'packages', platform), program = join(pkg, 'program/program');
  const helper = join(pkg, 'bin/dsoffice'), font = join(repo, 'test font.ttf'), docx = join(repo, 'test/fixtures/color-blocks.docx');
  for (const dir of [dirname(helper), program, dirname(docx)]) mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, 'test/fixtures/color-blocks.docx'), docx);
  writeFileSync(font, 'test font');
  writeFileSync(join(pkg, 'prebuilds.json'), JSON.stringify({ platform, status: 'built', engine: { programDirectory: 'program/program' } }));
  writeFileSync(helper, `
const assert = require('node:assert/strict'), fs = require('node:fs');
const args = process.argv.slice(2), value = name => args[args.indexOf(name) + 1];
const input = fs.readFileSync(0), output = value('--output-path');
assert.deepEqual(input, fs.readFileSync(${JSON.stringify(docx)}));
assert.equal(value('--input-bytes'), String(input.length)); assert.equal(value('--input-format'), 'docx');
assert.equal(value('--operation'), 'convert'); assert.equal(value('--format'), 'pdf');
assert.equal(value('--program-directory'), ${JSON.stringify(program)}); assert.equal(value('--font-file'), ${JSON.stringify(font)});
assert(fs.statSync(value('--profile-directory')).isDirectory()); assert.equal(process.env.LD_PRELOAD, undefined);
${result}`);
  let scratch;
  // Execute the fake staged helper with Node on all hosts (including Windows), preserving its actual args, pipes and exit status.
  const run = (file, args, options) => {
    assert.equal(file, helper);
    assert.equal(options.timeout, 60_000);
    scratch = dirname(args[args.indexOf('--profile-directory') + 1]);
    execFileSync(process.execPath, [file, ...args], options);
  };
  t.after(() => { assert(scratch); assert(!existsSync(scratch), 'private profile and output must be removed'); });
  return { repo, font, run };
}

const validPdf = `fs.writeFileSync(output, '%PDF-' + 'x'.repeat(96));`;
for (const platform of ['linux-arm64-glibc', 'linux-x64-glibc']) {
  test(`${platform} smoke runs the staged helper and accepts a PDF larger than 100 bytes`, t => {
    assert.deepEqual(smokeLinuxEngine(platform, fixture(t, platform, validPdf)), { platform, pdfBytes: 101 });
  });
}

for (const [name, body, expected] of [
  ['a nonzero exit even with a PDF', `${validPdf} process.exitCode = 17;`, { status: 17 }],
  ['no output file', '', { code: 'ENOENT' }],
  ['a PDF of only 100 bytes', `fs.writeFileSync(output, '%PDF-' + 'x'.repeat(95));`, /valid PDF header and size/],
  ['a large output without a PDF header', `fs.writeFileSync(output, 'x'.repeat(101));`, /valid PDF header and size/],
]) {
  test(`Linux smoke rejects ${name}`, t => {
    const platform = 'linux-arm64-glibc';
    assert.throws(() => smokeLinuxEngine(platform, fixture(t, platform, body)), expected);
  });
}
