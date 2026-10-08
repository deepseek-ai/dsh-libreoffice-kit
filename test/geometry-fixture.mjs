import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');
const template = readFileSync(new URL('./fixtures/one-sheet.xlsx', import.meta.url));
export const cellColors = ['D9EAD3', 'CFE2F3', 'F4CCCC', 'FFF2CC'];

export function columnName(index) {
  let name = '';
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26))
    name = String.fromCharCode(65 + (value - 1) % 26) + name;
  return name;
}

/** Valid, text-free cells provide exact fill colors independently of font rasterization. */
export function geometryWorkbook({ rows, columns }) {
  const files = unzipSync(template);
  files['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml']).replace('</Types>', '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'));
  files['xl/_rels/workbook.xml.rels'] = strToU8(strFromU8(files['xl/_rels/workbook.xml.rels']).replace('</Relationships>', '<Relationship Id="geometryStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'));
  const cols = columns.map((column, index) => `<col min="${index + 1}" max="${index + 1}" width="${column.width}" customWidth="1" hidden="${Number(column.hidden)}"/>`).join('');
  const data = rows.map((row, r) => {
    const cells = columns.map((_, c) => `<c r="${columnName(c)}${r + 1}" s="${(r * 3 + c) % cellColors.length}"/>`).join('');
    return `<row r="${r + 1}" ht="${row.height}" customHeight="1" hidden="${Number(row.hidden)}">${cells}</row>`;
  }).join('');
  files['xl/worksheets/sheet1.xml'] = strToU8(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${data}</sheetData></worksheet>`);
  const fills = cellColors.map(color => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`).join('');
  const formats = cellColors.map((_, index) => `<xf numFmtId="0" fontId="0" fillId="${index + 2}" borderId="0" xfId="0" applyFill="1"/>`).join('');
  files['xl/styles.xml'] = strToU8(`<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fills}</fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4">${formats}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
  return zipSync(files, { mtime: new Date('2000-01-01T00:00:00Z') });
}
