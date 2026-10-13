/** Page count of exported PDFs, read from the cross-reference table and page tree that LibreOffice writes. */
import { ConversionError } from './errors.ts'

/** LibreOffice ends each export with `startxref`, its byte offset, and `%%EOF`. */
const TRAILER_WINDOW_BYTES = 1024

function unreadable(reason: string): ConversionError {
  return new ConversionError('invalid-output', `LibreOffice produced a PDF without a readable page tree: ${reason}.`)
}

function crossReferences(pdf: Buffer, offset: number, end: number): Map<string, number> {
  const tokens = pdf.toString('latin1', offset, end).trim().split(/\s+/u)
  if (tokens[0] !== 'xref') throw unreadable('startxref does not point to a cross-reference table')
  const offsets = new Map<string, number>()
  for (let index = 1; index < tokens.length;) {
    const first = Number(tokens[index])
    const count = Number(tokens[index + 1])
    index += 2
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || count < 0 || index + count * 3 > tokens.length)
      throw unreadable('a cross-reference subsection is malformed')
    for (let entry = 0; entry < count; entry++, index += 3) {
      const [position, generation, kind] = [tokens[index]!, tokens[index + 1]!, tokens[index + 2]!]
      if (!/^\d{10}$/u.test(position) || !/^\d{5}$/u.test(generation) || (kind !== 'n' && kind !== 'f'))
        throw unreadable('a cross-reference entry is malformed')
      if (kind === 'n') offsets.set(`${first + entry} ${Number(generation)}`, Number(position))
    }
  }
  return offsets
}

function reference(dictionary: string, key: string): string | undefined {
  const match = new RegExp(`/${key}\\s+(\\d+)\\s+(\\d+)\\s+R\\b`, 'u').exec(dictionary)
  return match === null ? undefined : `${Number(match[1])} ${Number(match[2])}`
}

function indirectObject(pdf: Buffer, offsets: Map<string, number>, target: string): string {
  const offset = offsets.get(target)
  const end = offset === undefined ? -1 : pdf.indexOf('endobj', offset, 'latin1')
  const header = end < 0 ? null : /^(\d+)\s+(\d+)\s+obj\b/u.exec(pdf.toString('latin1', offset, end))
  if (header === null || `${Number(header[1])} ${Number(header[2])}` !== target)
    throw unreadable(`object ${target} is not at a cross-reference offset`)
  return header.input
}

/**
 * Read the page count of one complete PDF written by LibreOffice export.
 * Accepts the classic cross-reference table and uncompressed catalog and page-tree objects LibreOffice writes; rejects
 * truncated files, cross-reference streams, and references the table does not resolve.
 * @param bytes - Complete PDF output.
 * @returns The direct `/Count` of the catalog's root page tree.
 * @throws ConversionError `invalid-output` when the trailer, catalog, or page tree cannot be read.
 */
export function pdfPageCount(bytes: Uint8Array): number {
  const pdf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const windowStart = Math.max(0, pdf.length - TRAILER_WINDOW_BYTES)
  const tail = /startxref\s+(\d+)\s+%%EOF\s*$/u.exec(pdf.toString('latin1', windowStart))
  if (tail === null) throw unreadable('the file does not end with startxref and %%EOF')
  const startxref = windowStart + tail.index
  const table = Number(tail[1])
  const trailer = pdf.subarray(0, startxref).indexOf('trailer', table, 'latin1')
  if (trailer < 0) throw unreadable('startxref does not precede a trailer')
  const offsets = crossReferences(pdf, table, trailer)
  const root = reference(pdf.toString('latin1', trailer, startxref), 'Root')
  if (root === undefined) throw unreadable('the trailer has no /Root reference')
  const catalog = indirectObject(pdf, offsets, root)
  const pagesReference = /\/Type\s*\/Catalog\b/u.test(catalog) ? reference(catalog, 'Pages') : undefined
  if (pagesReference === undefined) throw unreadable('/Root is not a catalog with a /Pages reference')
  const pages = indirectObject(pdf, offsets, pagesReference)
  const count = /\/Type\s*\/Pages\b/u.test(pages) ? /\/Count\s+(\d+)\b(?!\s+\d+\s+R\b)/u.exec(pages) : null
  const value = count === null ? Number.NaN : Number(count[1])
  if (!Number.isSafeInteger(value)) throw unreadable('the root page tree has no direct /Count')
  return value
}
