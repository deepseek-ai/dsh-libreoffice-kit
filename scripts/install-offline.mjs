/** Install unmodified packages with their normal lifecycle and optional dependencies. */
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { npmCli, npmEnvironment, run } from './pack-utils.mjs';

/**
 * Install only the adapter directly; local overrides supply its offline dependency closure.
 * @param consumer - New consumer directory outside the source tree.
 * @param adapter - Adapter manifest and exact packed file.
 * @param archives - Dependency names and absolute tarball paths, including all engines.
 * @param work - Isolated npm configuration and executable directory.
 * @param options - Omit optional Office dependencies for SDK-only consumers; `direct` lists archives the consumer
 * depends on explicitly, such as the opt-in WASM engine, with the same `file:` source as their override.
 */
export function installOffline(consumer, adapter, archives, work, { omitOptional = false, direct = [] } = {}) {
  const tools = join(work, 'install-bin');
  mkdirSync(tools, { recursive: true });
  const node = join(tools, process.platform === 'win32' ? 'node.exe' : 'node');
  if (!existsSync(node)) {
    if (process.platform === 'win32') copyFileSync(process.execPath, node);
    else symlinkSync(process.execPath, node);
  }
  const cli = npmCli();
  const environment = npmEnvironment(work);
  for (const key of Object.keys(environment)) if (key.toLowerCase() === 'path') delete environment[key];
  environment.PATH = tools;
  environment.npm_config_script_shell = process.platform === 'win32' ? process.env.ComSpec : '/bin/sh';
  environment.npm_config_ignore_scripts = 'false';
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module',
    dependencies: { [adapter.manifest.name]: `file:${adapter.file}`,
      ...Object.fromEntries(direct.map(record => [record.name, `file:${record.file}`])) },
    overrides: Object.fromEntries(archives.map(record => [record.name, `file:${record.file}`])),
  }, null, 2) + '\n');
  run(process.execPath, [cli, 'install', '--offline', '--package-lock=false', '--foreground-scripts',
    ...(omitOptional ? ['--omit=optional'] : [])], { cwd: consumer, env: environment, timeout: 300_000 });
}
