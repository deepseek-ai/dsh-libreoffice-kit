/** Framed stdio fixture; no LibreOffice runtime or transport implementation is loaded. */
import assert from 'node:assert/strict'

const pixels = Buffer.alloc(163_855, Buffer.from([0x00, 0x0a, 0x0d, 0x1a, 0xff]))
let input = Buffer.alloc(0)
let paint
let final

function frame(control, binary = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(control))
  const header = Buffer.alloc(8)
  header.writeUInt32BE(json.length, 0)
  header.writeUInt32BE(binary.length, 4)
  return Buffer.concat([header, json, binary])
}

function receive(control) {
  if (control.op === 'paint') {
    paint = control
  } else if (control.op === 'info') {
    assert.ok(paint)
    assert.ok(Buffer.byteLength(paint.text) > 65_536)
    process.stdout.write(Buffer.concat([
      frame({ kind: 'event', type: 1, payload: 'before-info' }),
      frame({ kind: 'reply', id: control.id, ok: true, pid: process.pid }),
      frame({ kind: 'revision', revision: 2 }),
      frame({ kind: 'reply', id: paint.id, ok: true, text: paint.text }, pixels),
      frame({ kind: 'event', type: 2, payload: 'after-paint' }),
    ]))
  } else {
    assert.equal(control.op, 'final')
    final = control
  }
}

process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk])
  while (input.length >= 8) {
    const jsonLength = input.readUInt32BE(0)
    assert.equal(input.readUInt32BE(4), 0)
    if (input.length < 8 + jsonLength) return
    receive(JSON.parse(input.toString('utf8', 8, 8 + jsonLength)))
    input = input.subarray(8 + jsonLength)
  }
})
process.stdin.on('end', () => {
  assert.equal(input.length, 0)
  if (final) {
    process.stdout.end(Buffer.concat([
      frame({ kind: 'reply', id: final.id, ok: true, eof: true }, pixels),
      frame({ kind: 'event', type: 3, payload: 'stdin-eof' }),
      frame({ kind: 'revision', revision: 3 }),
    ]))
  }
})
process.stdout.write(frame({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true, pid: process.pid }))
