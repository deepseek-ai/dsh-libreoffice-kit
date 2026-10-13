/** Repository-authored comments added to the same visible Office content. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const { unzipSync, zipSync, strFromU8, strToU8 } = createRequire(new URL('../packages/entry/package.json', import.meta.url))('fflate');
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const presentation = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

/** @returns Annotated and unannotated inputs with identical page content, and saved comment sentinels. */
export function commentFixture(format, seed = 0) {
  const plain = readFileSync(new URL(`./fixtures/color-blocks.${format}`, import.meta.url));
  const files = unzipSync(plain);
  const author = `Comment Author ${seed}`;
  const texts = [`Hidden parent ${seed}`, `Hidden reply ${seed}`];
  const set = (path, text) => { files[path] = strToU8(text); };
  const append = (path, end, text) => set(path, strFromU8(files[path]).replace(end, `${text}${end}`));
  const override = (path, type) => append('[Content_Types].xml', '</Types>', `<Override PartName="/${path}" ContentType="${type}"/>`);
  const rel = (id, type, target) => `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"/>`;
  const rels = content => `<Relationships xmlns="${relationships}">${content}</Relationships>`;
  if (format === 'docx') {
    append('word/document.xml', '</w:p>', '<w:r><w:commentReference w:id="0"/><w:commentReference w:id="1"/></w:r>');
    set('word/document.xml', strFromU8(files['word/document.xml']).replace('<w:r>', '<w:commentRangeStart w:id="0"/><w:commentRangeStart w:id="1"/><w:r>')
      .replace('</w:r>', '</w:r><w:commentRangeEnd w:id="1"/><w:commentRangeEnd w:id="0"/>'));
    set('word/_rels/document.xml.rels', rels(rel('comments', 'comments', 'comments.xml')
      + '<Relationship Id="extended" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>'));
    set('word/comments.xml', `<w:comments xmlns:w="${word}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">${texts.map((text, id) =>
      `<w:comment w:id="${id}" w:author="${author}" w:initials="CA" w:date="2026-01-01T00:00:00Z"><w:p w14:paraId="${id === 0 ? '01000000' : '02000000'}"><w:r><w:t>${text}</w:t></w:r></w:p></w:comment>`).join('')}</w:comments>`);
    set('word/commentsExtended.xml', '<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:commentEx w15:paraId="01000000" w15:done="0"/><w15:commentEx w15:paraId="02000000" w15:paraIdParent="01000000" w15:done="0"/></w15:commentsEx>');
    override('word/comments.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml');
    override('word/commentsExtended.xml', 'application/vnd.ms-word.commentsExtended+xml');
  } else if (format === 'pptx') {
    set('ppt/slides/_rels/slide1.xml.rels', rels(rel('comments', 'comments', '../comments/comment1.xml')));
    append('ppt/_rels/presentation.xml.rels', '</Relationships>', rel('authors', 'commentAuthors', 'commentAuthors.xml'));
    set('ppt/comments/comment1.xml', `<p:cmLst xmlns:p="${presentation}">${texts.map((text, index) =>
      `<p:cm authorId="0" dt="2026-01-01T00:00:00Z" idx="${index + 1}"><p:pos x="${1000 + seed * 113 + index * 1600}" y="${1000 + index * 900}"/><p:text>${text}</p:text></p:cm>`).join('')}</p:cmLst>`);
    set('ppt/commentAuthors.xml', `<p:cmAuthorLst xmlns:p="${presentation}"><p:cmAuthor id="0" name="${author}" initials="CA" lastIdx="2" clrIdx="0"/></p:cmAuthorLst>`);
    override('ppt/comments/comment1.xml', 'application/vnd.openxmlformats-officedocument.presentationml.comments+xml');
    override('ppt/commentAuthors.xml', 'application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml');
  } else if (format === 'xlsx') {
    set('xl/worksheets/_rels/sheet1.xml.rels', rels(rel('comments', 'comments', '../comments1.xml') + rel('notes', 'vmlDrawing', '../drawings/vmlDrawing1.vml')));
    append('xl/worksheets/sheet1.xml', '</worksheet>', '<legacyDrawing xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="notes"/>');
    set('xl/comments1.xml', `<comments xmlns="${spreadsheet}"><authors><author>${author}</author></authors><commentList>${texts.map((text, index) =>
      `<comment ref="${index === 0 ? 'A1' : 'B2'}" authorId="0"><text><r><t>${text}</t></r></text></comment>`).join('')}</commentList></comments>`);
    set('xl/drawings/vmlDrawing1.vml', `<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>${texts.map((_, index) =>
      `<v:shape id="_x0000_s${1025 + index}" type="#_x0000_t202" style="position:absolute;margin-left:80pt;margin-top:${10 + index * 70}pt;width:100pt;height:60pt;z-index:1;visibility:visible" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"/></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:Anchor>1, 15, 0, 2, 3, 15, 4, 4</x:Anchor><x:AutoFill>False</x:AutoFill><x:Row>${index}</x:Row><x:Column>${index}</x:Column><x:Visible/></x:ClientData></v:shape>`).join('')}</xml>`);
    override('xl/comments1.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml');
    append('[Content_Types].xml', '</Types>', '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>');
  } else throw new Error(`Unsupported comment fixture: ${format}`);
  return { plain, annotated: zipSync(files, { mtime: new Date('2000-01-01T00:00:00Z') }), author, texts };
}

/** @returns All exported comment/author XML for preservation checks, without normalizing source bytes. */
export function savedComments(bytes) {
  return Object.entries(unzipSync(bytes)).filter(([path]) => /comment.*\.xml$/i.test(path)).map(([, content]) => strFromU8(content)).join('\n');
}
