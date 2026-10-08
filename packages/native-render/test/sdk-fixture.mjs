/** Select the installed release payload only for tests; production loading has no path override. */
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
export const packageRoot = process.env.DSH_NATIVE_RENDER_PACKAGE_ROOT
  ? resolve(process.env.DSH_NATIVE_RENDER_PACKAGE_ROOT) : fileURLToPath(new URL('../', import.meta.url));
export const { createBudget, createReceiver, createProducer, getAdapter } = await import(pathToFileURL(resolve(packageRoot, 'index.mjs')).href);
