/** Run one conversion with the staged Linux helper before archiving its CI payload. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMain, readJson, root } from './platform-matrix.mjs';
import { regularFile, safePath } from './verify-artifacts.mjs';

export function smokeLinuxEngine(platform, { repo = root, font = '/usr/share/fonts/dejavu/DejaVuSans.ttf', run = execFileSync } = {}) {
  assert(['linux-x64-glibc', 'linux-arm64-glibc'].includes(platform), 'Expected a Linux glibc target');
  const directory = join(repo, 'packages', platform);
  const manifest = readJson(join(directory, 'prebuilds.json'));
  assert(manifest.platform === platform && manifest.status === 'built', 'Expected the staged engine for this platform');
  const program = join(directory, safePath(manifest.engine.programDirectory));
  const helper = regularFile(directory, 'bin/dsoffice');
  const input = readFileSync(join(repo, 'test/fixtures/color-blocks.docx'));
  assert(statSync(font).isFile(), `Missing smoke test font: ${font}`);
  const work = mkdtempSync(join(tmpdir(), 'kit-linux-smoke-'));
  try {
    const profile = join(work, 'profile'), output = join(work, 'converted.pdf');
    mkdirSync(profile, { mode: 0o700 });
    run(helper, ['--operation', 'convert', '--program-directory', program, '--input-format', 'docx', '--input-bytes', String(input.length),
      '--profile-directory', profile, '--font-file', font, '--format', 'pdf', '--output-path', output,
      '--max-output-bytes', String(4 * 1024 * 1024), '--max-image-resolution', '300'], {
      input, timeout: 60_000, killSignal: 'SIGKILL', stdio: ['pipe', 'inherit', 'inherit'],
      // The normal adapter also excludes loader overrides: a preloaded libgcc can hide a broken static helper.
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: profile, TMPDIR: profile,
        LD_LIBRARY_PATH: program, SAL_DISABLE_PRINTERLIST: '1', SAL_DISABLE_DEFAULTPRINTER: '1' },
    });
    const pdf = readFileSync(output);
    assert(pdf.length > 100 && pdf.subarray(0, 5).equals(Buffer.from('%PDF-')), 'Smoke conversion did not produce a valid PDF header and size');
    return { platform, pdfBytes: pdf.length };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (isMain(import.meta.url)) console.log(JSON.stringify(smokeLinuxEngine(process.argv[2])));
