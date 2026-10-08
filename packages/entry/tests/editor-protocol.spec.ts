/** Wire failures must reject before allocation or partial result delivery. */
import { describe, expect, it } from 'vitest'
import { EditorFrameReader, decodeEditorPixels, encodeEditorRequest, type EditorFrame } from '../src/editor-protocol.ts'

function output(control: object, pixels = Buffer.alloc(0)): Buffer {
  const encoded = encodeEditorRequest(control)
  encoded.writeUInt32BE(pixels.length, 4)
  return Buffer.concat([encoded, pixels])
}

describe('native editor frames', () => {
  it('borrows straight RGBA bytes, including an unaligned payload, without altering alpha', () => {
    const binary = Buffer.from([90, 50, 10, 128, 0, 0, 0, 0, 5, 80, 255, 255])
    const frames: EditorFrame[] = []
    const reader = new EditorFrameReader(16, frame => frames.push(frame))
    reader.push(output({ pixelWidth: 3, pixelHeight: 1, revision: 2, pixelFormat: 'rgba-straight', part: 0, ended: false }, binary))
    const result = decodeEditorPixels(frames[0]!)
    expect(result.pixels.buffer).toBe(frames[0]!.pixels.buffer)
    expect(result.pixels.byteOffset).toBe(frames[0]!.pixels.byteOffset)
    expect(result.pixels.constructor).toBe(Uint8Array)
    expect(result.pixels).toEqual(new Uint8Array(binary))
    expect(result).toMatchObject({ width: 3, height: 1, revision: 2, part: 0, ended: false })
    reader.push(output({ kind: 'event' }, Buffer.alloc(16, 255)))
    expect(result.pixels).toEqual(new Uint8Array(binary))
  })
  it('rejects unknown pixel formats, mismatched dimensions and invalid native counters', () => {
    const control = { pixelWidth: 1, pixelHeight: 1, revision: 0, pixelFormat: 'rgba-straight' }
    for (const invalid of [{ pixelFormat: undefined, tileMode: 0 }, { pixelFormat: 'bgra-premultiplied' },
      { pixelWidth: 0 }, { pixelWidth: 4097 }, { pixelHeight: 4097 }, { pixelWidth: 2 }, { pixelHeight: 1.5 },
      { revision: -1 }, { part: -1 }])
      expect(() => decodeEditorPixels({ control: { ...control, ...invalid }, pixels: Buffer.alloc(4) })).toThrow(/pixel|field/)
  })
  it('accepts every split point and coalesced records without losing pixel bytes', () => {
    const binary = Buffer.from([0, 255, 128, 10, 13, 0, 4, 255])
    const bytes = Buffer.concat([output({ kind: 'reply', id: 1 }, binary), output({ kind: 'event', payload: '中文' })])
    for (let split = 0; split <= bytes.length; split++) {
      const frames: EditorFrame[] = []
      const reader = new EditorFrameReader(16, frame => frames.push(frame))
      reader.push(bytes.subarray(0, split)); reader.push(bytes.subarray(split)); reader.finish()
      expect(frames).toEqual([{ control: { kind: 'reply', id: 1 }, pixels: binary }, { control: { kind: 'event', payload: '中文' }, pixels: Buffer.alloc(0) }])
    }
  })
  it('rejects oversized headers before accepting their bodies', () => {
    for (const [json, binary] of [[0, 0], [1024 * 1024 + 1, 0], [1, 17]]) {
      const header = Buffer.alloc(8); header.writeUInt32BE(json!, 0); header.writeUInt32BE(binary!, 4)
      expect(() => new EditorFrameReader(16, () => {}).push(header)).toThrow(/length/)
    }
    expect(() => encodeEditorRequest({ text: 'x'.repeat(1024 * 1024) })).toThrow(/1 MiB/)
  })
  it('accepts fragmented large selection replies within the configured output budget', () => {
    const text = 'formatted cell '.repeat(100000)
    const json = Buffer.from(JSON.stringify({ kind: 'reply', id: 1, text }))
    const header = Buffer.alloc(8); header.writeUInt32BE(json.length)
    const frames: EditorFrame[] = []
    const reader = new EditorFrameReader(16, frame => frames.push(frame), 2 * 1024 * 1024)
    reader.push(header)
    for (let start = 0; start < json.length; start += 65536) reader.push(json.subarray(start, start + 65536))
    reader.finish()
    expect(frames).toEqual([{ control: { kind: 'reply', id: 1, text }, pixels: Buffer.alloc(0) }])
    expect(() => new EditorFrameReader(16, () => {}, json.length - 1).push(header)).toThrow(/length/)
  })
  it('rejects truncated headers and pixel bodies at EOF', () => {
    const bytes = output({ ok: true }, Buffer.alloc(8))
    for (let length = 1; length < bytes.length; length++) {
      const reader = new EditorFrameReader(16, () => {})
      reader.push(bytes.subarray(0, length))
      expect(() => reader.finish()).toThrow(/during a frame/)
    }
  })
  it('rejects malformed JSON and non-object control records', () => {
    for (const json of ['?', 'null', '[]', 'false']) {
      const header = Buffer.alloc(8); header.writeUInt32BE(Buffer.byteLength(json))
      expect(() => new EditorFrameReader(16, () => {}).push(Buffer.concat([header, Buffer.from(json)]))).toThrow()
    }
  })
})
