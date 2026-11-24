/** Select the engine targets one LibreOffice Kit build native dispatch compiles. */
import { githubMatrix } from './github-matrix.mjs';
import { targets as sdkTargets } from '../packages/frame-forwarding/scripts/metadata.mjs';

/**
 * Artifacts a candidate imports from one successful build native run: an engine payload
 * for every adapter-declared target and an SDK prebuild for every frame-forwarding SDK
 * platform. Payloads of undeclared development targets in the same run are ignored.
 * @param declared - Adapter-declared platforms, native targets and `wasm`.
 * @param sdkPlatforms - Platforms the frame-forwarding SDK ships prebuilds for.
 * @returns the required artifact names and the native platforms to import.
 */
export function candidateArtifacts(declared = githubMatrix(['--released-only']).include.map(row => row.platform), sdkPlatforms = sdkTargets) {
  for (const platform of sdkPlatforms)
    if (!declared.includes(platform)) throw new Error(`The frame-forwarding SDK platform ${platform} is not a declared engine target`);
  return {
    payloads: declared.map(platform => `core-payload-${platform}`),
    sdkPrebuilds: sdkPlatforms.map(platform => `sdk-prebuild-${platform}`),
    native: declared.filter(platform => platform !== 'wasm'),
  };
}

/**
 * Plan the build jobs for a dispatch.
 *
 * An empty selection builds every target the adapter declares. An explicit selection may
 * also name a development recipe from `targets` that the adapter does not declare, so a
 * hosted run can establish that the recipe compiles; such payloads never enter a
 * candidate, because candidate assembly imports declared targets only.
 * @param selection - Comma-separated platform names from the workflow input.
 * @param hosts - Runner family for each buildable platform.
 * @param matrices - Declared rows and every recipe row, as `githubMatrix` reports them.
 * @returns every planned row, split into the hosted native, Linux container and WASM jobs.
 */
export function planEngineBuilds(selection, hosts, {
  declared = githubMatrix(['--released-only']).include,
  recipes = githubMatrix([]).include,
} = {}) {
  const selected = [...new Set(String(selection ?? '').split(',').map(value => value.trim()).filter(Boolean))];
  for (const platform of selected)
    if (!recipes.some(row => row.platform === platform)) throw new Error(`Unknown build target: ${platform}`);
  for (const row of declared)
    if (!hosts[row.platform]) throw new Error(`No runner family is configured for the declared target ${row.platform}`);
  const rows = selected.length === 0 ? declared : recipes.filter(row => selected.includes(row.platform));
  if (rows.length === 0) throw new Error('No build target matches the selection');
  const planned = rows.map(row => {
    if (!hosts[row.platform]) throw new Error(`No runner family is configured for the development target ${row.platform}`);
    return { platform: row.platform, ...hosts[row.platform], declared: declared.some(entry => entry.platform === row.platform) };
  });
  const linux = row => row.platform !== 'wasm' && recipes.find(entry => entry.platform === row.platform)?.os === 'linux';
  return {
    planned,
    native: planned.filter(row => row.platform !== 'wasm' && !linux(row)),
    linux: planned.filter(linux),
    wasm: planned.find(row => row.platform === 'wasm'),
  };
}

/** Step summary lines that mark undeclared development targets. */
export function planSummary(plan) {
  return ['### Engine build plan', '',
    ...plan.planned.map(row => `- \`${row.platform}\` on \`${row.runner}\``
      + `${row.container ? ` in \`${row.container}\`` : ''}${row.cross === '--cross' ? ' (cross-compiled)' : ''}`
      + `${row.declared ? '' : ' (undeclared development target; never imported into a candidate)'}`),
    '', 'Compiled payloads are qualified later on matching target hardware.'];
}
