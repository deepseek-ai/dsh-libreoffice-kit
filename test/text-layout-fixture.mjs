import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');
const template = readFileSync(new URL('./fixtures/one-slide.pptx', import.meta.url));
const emu = twips => twips * 635;

/** Cell fills separate glyph bounds from borders without depending on a particular font rasterizer. */
export function textLayoutPresentation({ merged = false, multiline = false, shape = 'rect' } = {}) {
  const files = unzipSync(template), regions = [];
  const run = (text, size, style = '') => `<a:r><a:rPr lang="en-US" sz="${size * 100}" ${style}><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>${text}</a:t></a:r>`;
  const paragraph = (text, size, align, style) => `<a:p><a:pPr algn="${align}"/>${run(text, size, style)}<a:endParaRPr lang="en-US" sz="${size * 100}"/></a:p>`;
  const body = (name, size, align = 'l', style = '') => `${paragraph(name, size, align, style)}${multiline ? paragraph('Second line', size, align, style) : ''}`;
  const box = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr${shape === 'rect' ? ' txBox="1"' : ''}/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(1200)}" y="${emu(600)}"/><a:ext cx="${emu(10800)}" cy="${emu(2100)}"/></a:xfrm><a:prstGeom prst="${shape}"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>${body('PlainText', 20)}</p:txBody></p:sp>`;
  regions.push({ name: 'PlainText', x: 1200, y: 600, width: 10800, height: 2100 });
  const rows = Array.from({ length: 3 }, (_, r) => {
    const cells = Array.from({ length: 3 }, (_, c) => {
      const covered = merged && ((r === 0 && c === 1) || (r === 2 && c === 2));
      const horizontal = merged && r === 0 && c === 0, vertical = merged && r === 1 && c === 2;
      const span = horizontal ? ' gridSpan="2"' : vertical ? ' rowSpan="2"' : covered ? (r === 0 ? ' hMerge="1"' : ' vMerge="1"') : '';
      const name = `R${r + 1}C${c + 1}`, size = [12, 18, 24][c];
      if (!covered) regions.push({ name, x: 1200 + c * 3600, y: 3600 + r * 1800, width: horizontal ? 7200 : 3600, height: vertical ? 3600 : 1800 });
      const text = covered ? '<a:p/>' : body(name, size, ['l', 'ctr', 'r'][c], c === 1 ? 'b="1"' : c === 2 ? 'i="1"' : '');
      const borders = ['L', 'R', 'T', 'B'].map(side => `<a:ln${side}><a:noFill/></a:ln${side}>`).join('');
      return `<a:tc${span}><a:txBody><a:bodyPr/><a:lstStyle/>${text}</a:txBody><a:tcPr anchor="${['t', 'ctr', 'b'][r]}" marT="${emu(72 + c * 72)}" marB="${emu(72 + c * 72)}">${borders}<a:solidFill><a:srgbClr val="E6EEF5"/></a:solidFill></a:tcPr></a:tc>`;
    }).join('');
    return `<a:tr h="${emu(1800)}">${cells}</a:tr>`;
  }).join('');
  const table = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(1200)}" y="${emu(3600)}"/><a:ext cx="${emu(10800)}" cy="${emu(5400)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>${Array.from({ length: 3 }, () => `<a:gridCol w="${emu(3600)}"/>`).join('')}</a:tblGrid>${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
  const slide = strFromU8(files['ppt/slides/slide1.xml']).replace(/<p:sp>.*?<\/p:sp>/s, box + table);
  files['ppt/slides/slide1.xml'] = strToU8(slide);
  return { bytes: zipSync(files, { mtime: new Date('2000-01-01T00:00:00Z') }), regions };
}
