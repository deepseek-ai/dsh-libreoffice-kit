/** Verify the fixed, Electron-independent DSH producer SDK source receipt. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export function renderSdkFiles(root) {
  const directory = 'engine/native/render-sdk';
  const receipt = JSON.parse(readFileSync(join(root, directory, 'receipt.json'), 'utf8'));
  if (receipt.package !== '@deepseek-ai/native-render' || receipt.version !== '0.1.0' || receipt.protocolVersion !== 1)
    throw new Error('Unsupported native render SDK source receipt');
  const files = Object.keys(receipt.files);
  for (const file of files) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(file)) throw new Error('Invalid native render SDK receipt path');
    const bytes = readFileSync(join(root, directory, file));
    if (createHash('sha256').update(bytes).digest('hex') !== receipt.files[file]) throw new Error(`Native render SDK source hash differs: ${file}`);
  }
  return [`${directory}/receipt.json`, ...files.map(file => `${directory}/${file}`)];
}
