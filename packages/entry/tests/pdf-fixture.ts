/** PDFs with the byte layout LibreOffice export writes: classic cross-reference table, catalog, and flat page tree. */

/** Replaceable parts of a generated fixture. */
export interface PdfFixtureParts {
  /** Catalog dictionary text; defaults to a catalog referencing the page tree. */
  readonly catalog?: string
  /** Root page-tree dictionary text; defaults to `/Type/Pages` with direct `/Kids` and `/Count`. */
  readonly pages?: string
  /** Trailer dictionary text; defaults to `/Size` and `/Root`. */
  readonly trailer?: string
  /** Rewrites the complete cross-reference section before it is written. */
  readonly xref?: (section: string) => string
  /** Text after the trailer dictionary; defaults to `startxref`, the table offset, and `%%EOF`. */
  readonly tail?: (offset: number) => string
  /** Omit `endobj` after the catalog, which is the last object. */
  readonly unterminatedCatalog?: boolean
}

/**
 * Build one PDF whose object offsets are exact byte offsets.
 * @param pageCount - Leaf page objects and the page tree's `/Count`.
 * @param parts - Replacements for malformed-structure cases.
 * @returns Latin-1 encoded PDF bytes.
 */
export function pdfFixture(pageCount = 1, parts: PdfFixtureParts = {}): Uint8Array {
  const pagesNumber = pageCount + 1
  const catalogNumber = pageCount + 2
  const bodies = Array.from({ length: pageCount }, () => `<</Type/Page/Parent ${pagesNumber} 0 R/MediaBox[0 0 612 792]>>`)
  bodies.push(parts.pages ?? `<</Type/Pages\n/Kids[ ${Array.from({ length: pageCount }, (_, index) => `${index + 1} 0 R`).join(' ')} ]\n/Count ${pageCount}>>`)
  bodies.push(parts.catalog ?? `<</Type/Catalog/Pages ${pagesNumber} 0 R\n>>`)
  let text = '%PDF-1.7\n%\xe4\xfc\xf6\xdf\n'
  const offsets: number[] = []
  bodies.forEach((body, index) => {
    offsets.push(text.length)
    const last = index === bodies.length - 1
    text += `${index + 1} 0 obj\n${body}\n${last && parts.unterminatedCatalog ? '' : 'endobj\n'}\n`
  })
  const table = text.length
  const section = `xref\n0 ${catalogNumber + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  text += (parts.xref ?? (value => value))(section)
  text += `trailer\n${parts.trailer ?? `<</Size ${catalogNumber + 1}/Root ${catalogNumber} 0 R\n>>`}\n`
  text += (parts.tail ?? (offset => `startxref\n${offset}\n%%EOF\n`))(table)
  return new Uint8Array(Buffer.from(text, 'latin1'))
}
