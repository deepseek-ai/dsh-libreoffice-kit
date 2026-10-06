/** Writer text/table fixture with a scaled PNG containing opaque and translucent green checks. */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');
export function graphiteWriterFixture() {
    const files = unzipSync(readFileSync(new URL('./fixtures/color-blocks.docx', import.meta.url)));
    const image = new PNG({ width: 64, height: 64 });
    for (let y = 0; y < 64; y++)
        for (let x = 0; x < 64; x++) {
            const offset = (y * 64 + x) * 4;
            image.data.set([0, 220, 0, (Math.floor(x / 8) + Math.floor(y / 8)) % 2 ? 255 : 100], offset);
        }
    const drawing = `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Alpha checker"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="Alpha checker"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdAlpha"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
    files['word/document.xml'] = strToU8(strFromU8(files['word/document.xml'])
        .replaceAll('<w:rPr>', '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/>')
        .replace('<w:sectPr>', drawing + '<w:sectPr>'));
    files['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml'])
        .replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'));
    files['word/media/alpha.png'] = PNG.sync.write(image);
    files['word/_rels/document.xml.rels'] = strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdAlpha" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/alpha.png"/></Relationships>');
    return zipSync(files);
}
