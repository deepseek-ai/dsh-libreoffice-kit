/** Exported PDF page counts come from LibreOffice's cross-reference table and root page tree. */
import { describe, expect, it } from 'vitest'
import { pdfPageCount } from '../src/pdf.ts'
import { pdfFixture } from './pdf-fixture.ts'

const rejects = (bytes: Uint8Array, reason: RegExp) => {
  expect(() => pdfPageCount(bytes)).toThrow(expect.objectContaining({ code: 'invalid-output', message: expect.stringMatching(reason) }))
}

describe('PDF page count', () => {
  it('reads the root page-tree count through the trailer and catalog', () => {
    expect(pdfPageCount(pdfFixture(1))).toBe(1)
    expect(pdfPageCount(pdfFixture(3))).toBe(3)
    const bytes = pdfFixture(2)
    const padded = new Uint8Array(bytes.length + 8)
    padded.set(bytes, 4)
    expect(pdfPageCount(padded.subarray(4, 4 + bytes.length))).toBe(2)
  })

  it('rejects truncated files and a startxref offset without a trailer', () => {
    const bytes = pdfFixture(2)
    rejects(bytes.subarray(0, bytes.length - 6), /startxref and %%EOF/)
    rejects(pdfFixture(1, { tail: () => 'startxref\n999999\n%%EOF\n' }), /does not precede a trailer/)
  })

  it('rejects malformed cross-reference tables', () => {
    rejects(pdfFixture(1, { tail: () => 'startxref\n0\n%%EOF\n' }), /not point to a cross-reference table/)
    rejects(pdfFixture(1, { xref: section => section.replace('xref\n0 4\n', 'xref\nzero 4\n') }), /subsection is malformed/)
    rejects(pdfFixture(1, { xref: section => section.replace('xref\n0 4\n', 'xref\n0 9\n') }), /subsection is malformed/)
    rejects(pdfFixture(1, { xref: section => section.replace('xref\n0 4\n', 'xref\n0 -1\n') }), /subsection is malformed/)
    for (const entry of ['000000015 00000 n', '0000000015 0000 n', '0000000015 00000 x'])
      rejects(pdfFixture(1, { xref: section => section.replace(/\d{10} 00000 n/u, entry) }), /entry is malformed/)
  })

  it('rejects unresolved, misplaced, and unterminated objects', () => {
    rejects(pdfFixture(1, { trailer: '<</Size 4>>' }), /no \/Root reference/)
    rejects(pdfFixture(1, { trailer: '<</Size 4/Root 9 0 R>>' }), /object 9 0 is not at a cross-reference offset/)
    rejects(pdfFixture(1, { trailer: '<</Size 4/Root 3 1 R>>' }), /object 3 1 is not at a cross-reference offset/)
    rejects(pdfFixture(1, { xref: section => section.replace(/(\d{10} 00000 n \n)$/u, '0000000015 00000 n \n') }), /object 3 0 is not at/)
    rejects(pdfFixture(1, { unterminatedCatalog: true }), /object 3 0 is not at/)
  })

  it('requires a catalog that references a page tree with a direct count', () => {
    rejects(pdfFixture(1, { trailer: '<</Size 4/Root 2 0 R>>' }), /not a catalog with a \/Pages reference/)
    rejects(pdfFixture(1, { catalog: '<</Type/Catalog>>' }), /not a catalog with a \/Pages reference/)
    rejects(pdfFixture(1, { catalog: '<</Type/Catalog/Pages 1 0 R>>' }), /no direct \/Count/)
    rejects(pdfFixture(1, { pages: '<</Type/Pages/Kids[ 1 0 R ]/Count 5 0 R>>' }), /no direct \/Count/)
    rejects(pdfFixture(1, { pages: '<</Type/Pages/Kids[ 1 0 R ]/Count 99999999999999999999>>' }), /no direct \/Count/)
  })
})
