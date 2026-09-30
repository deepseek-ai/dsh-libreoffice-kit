/** Calc cells with explicit vertical alignment and fixed row geometry. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');

export function calcEditFixture({ alignment, multiline, rowHeight }) {
  const files = unzipSync(readFileSync(new URL('./fixtures/color-blocks.xlsx', import.meta.url)));
  let styles = strFromU8(files['xl/styles.xml']);
  styles = styles.replace(/(<cellXfs[^>]*>)<xf([^>]*?)\/>/,
    (_, prefix, attributes) => `${prefix}<xf${attributes} applyAlignment="1"><alignment${alignment ? ` vertical="${alignment}"` : ''} wrapText="${multiline ? 'true' : 'false'}"/></xf>`);
  files['xl/styles.xml'] = strToU8(styles);
  let sheet = strFromU8(files['xl/worksheets/sheet1.xml']);
  sheet = sheet.replace(/<row r="2"[^>]*>/, `<row r="2" ht="${rowHeight}" customHeight="1">`)
    .replace(/<c r="A2"[^>]*>[\s\S]*?<\/c>/, `<c r="A2" s="0" t="inlineStr"><is><t>Office${multiline ? '&#10;Second' : ''}</t></is></c>`);
  files['xl/worksheets/sheet1.xml'] = strToU8(sheet);
  return zipSync(files);
}
