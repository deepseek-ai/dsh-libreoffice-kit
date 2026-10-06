import type { EditorPixels } from './editor-types.ts'

/** Bounded binary records shared by the native editor's process reader and writer. */
export interface EditorFrame {
  readonly control: Record<string, unknown>
  readonly pixels: Buffer
}

/** Encode a control record; the native editor accepts no binary input. */
export function encodeEditorRequest(control: object): Buffer {
  const json = Buffer.from(JSON.stringify(control))
  if (json.length > 1024 * 1024) throw new RangeError('Editor request exceeds 1 MiB.')
  const header = Buffer.alloc(8)
  header.writeUInt32BE(json.length)
  return Buffer.concat([header, json])
}

/** Parses fragmented records without repeatedly copying a partial pixel frame. */
export class EditorFrameReader {
  private readonly header = Buffer.alloc(8)
  private headerBytes = 0
  private body: Buffer | undefined
  private bodyBytes = 0
  private jsonBytes = 0

  constructor(private readonly maxPixelBytes: number, private readonly receive: (frame: EditorFrame) => void,
    private readonly maxControlBytes = 1024 * 1024) {}

  /** Consume arbitrary process chunks; invalid sizes or JSON are fatal to the session. */
  push(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length) {
      if (this.body === undefined) {
        const count = Math.min(8 - this.headerBytes, chunk.length - offset)
        chunk.copy(this.header, this.headerBytes, offset, offset + count)
        offset += count; this.headerBytes += count
        if (this.headerBytes !== 8) continue
        this.jsonBytes = this.header.readUInt32BE(0)
        const pixels = this.header.readUInt32BE(4)
        if (this.jsonBytes < 1 || this.jsonBytes > this.maxControlBytes || pixels > this.maxPixelBytes)
          throw new RangeError('Native editor returned an invalid frame length.')
        this.body = Buffer.allocUnsafe(this.jsonBytes + pixels)
        this.bodyBytes = 0
      }
      const count = Math.min(this.body.length - this.bodyBytes, chunk.length - offset)
      chunk.copy(this.body, this.bodyBytes, offset, offset + count)
      offset += count; this.bodyBytes += count
      if (this.bodyBytes !== this.body.length) continue
      const value: unknown = JSON.parse(this.body.toString('utf8', 0, this.jsonBytes))
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid editor control record.')
      const frame = { control: value as Record<string, unknown>, pixels: this.body.subarray(this.jsonBytes) }
      this.headerBytes = 0; this.body = undefined
      this.receive(frame)
    }
  }

  /** Reject truncated records when stdout closes. */
  finish(): void {
    if (this.headerBytes !== 0 || this.body !== undefined) throw new Error('Native editor closed during a frame.')
  }
}

/** Read an integer from the native process, rejecting invalid counters and dimensions. */
export function editorInteger(control: Record<string, unknown>, key: string, minimum = 0): number {
  const value = control[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error(`Invalid editor response field: ${key}.`)
  return value
}

/** Validate straight RGBA and retain the reader-owned buffer without copying its pixels. */
export function decodeEditorPixels({ control: c, pixels }: EditorFrame): EditorPixels {
  const width = editorInteger(c, 'pixelWidth', 1), height = editorInteger(c, 'pixelHeight', 1)
  if (width > 4096 || height > 4096 || pixels.length !== width * height * 4 || c.pixelFormat !== 'rgba-straight')
    throw new Error('Invalid native editor pixel result.')
  return { width, height, pixels: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength), revision: editorInteger(c, 'revision'),
    ...(c.part === undefined ? {} : { part: editorInteger(c, 'part') }), ...(c.ended === undefined ? {} : { ended: c.ended === true }) }
}
