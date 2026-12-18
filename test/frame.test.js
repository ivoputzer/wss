import { test } from 'yieldx'
import assert from 'node:assert/strict'
import {
  FrameParser,
  IS_LE,
  OP_BINARY,
  OP_CONTINUATION,
  OP_PING,
  OP_PONG,
  OP_TEXT,
  PREFRAMED,
  buildMaskWord,
  encodeCloseFrame,
  encodeFrame,
  encodeHeader,
  isValidCloseCode,
  normalizePayload,
  preframeMessage,
  unmaskInPlace
} from '../src/frame.js'

import { buildClientFrame } from './frame-helpers.js'

export default function * () {
  yield test`isValidCloseCode enforces RFC 6455 §7.4 wire rules`(() => {
    for (const valid of [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 4999]) {
      assert.equal(isValidCloseCode(valid), true, `Expected ${valid} valid`)
    }
    for (const invalid of [999, 1004, 1005, 1006, 1015, 1016, 2999, 5000, 1000.5, NaN, '1000', null]) {
      assert.equal(isValidCloseCode(invalid), false, `Expected ${invalid} invalid`)
    }
  })

  yield test`unmaskInPlace SWAR matches byte-by-byte scalar XOR across all alignments and endianness`(() => {
    assert.equal(typeof IS_LE, 'boolean')
    const mask4 = new Uint8Array([0x11, 0x22, 0x33, 0x44])
    assert.equal(buildMaskWord(mask4, 0, true) >>> 0, 0x44332211)
    assert.equal(buildMaskWord(mask4, 0, false) >>> 0, 0x11223344)
    assert.equal(buildMaskWord(mask4, 1, false) >>> 0, 0x22334411)

    const mask = new Uint8Array([0xa5, 0x5a, 0xf0, 0x0f])
    for (let offset = 0; offset < 8; offset++) {
      for (const len of [0, 1, 2, 3, 7, 8, 9, 10, 11, 15, 16, 31, 64, 129]) {
        const backing = new Uint8Array(offset + len + 8)
        const view = backing.subarray(offset, offset + len)
        const expected = new Uint8Array(len)
        for (let i = 0; i < len; i++) {
          const b = (i * 73 + offset * 19) & 0xff
          view[i] = b ^ mask[i & 3]
          expected[i] = b
        }
        unmaskInPlace(view, mask)
        assert.deepEqual(view, expected)
      }
    }
  })

  yield test`normalizePayload, encodeHeader, encodeFrame, encodeCloseFrame, and preframeMessage`(() => {
    assert.equal(normalizePayload('hi').opcode, OP_TEXT)
    assert.equal(normalizePayload('hi', { binary: true }).opcode, OP_BINARY)
    assert.equal(normalizePayload(new Uint8Array([1])).opcode, OP_BINARY)
    assert.equal(normalizePayload(new Uint8Array([1]), { binary: false }).opcode, OP_TEXT)

    const ab = new ArrayBuffer(8)
    const i16 = new Int16Array(ab, 2, 2)
    i16[0] = 0x0102
    assert.equal(normalizePayload(i16).payload.byteLength, 4)
    assert.equal(normalizePayload(ab).payload.byteLength, 8)
    assert.throws(() => normalizePayload(12345), TypeError)

    assert.equal(encodeHeader(OP_TEXT, 5).byteLength, 2)
    assert.equal(encodeHeader(OP_TEXT, 5, false)[0], OP_TEXT)
    assert.equal(encodeHeader(OP_BINARY, 300).byteLength, 4)
    assert.equal(encodeHeader(OP_BINARY, 70000).byteLength, 10)

    assert.deepEqual(encodeFrame(OP_PING), new Uint8Array([0x89, 0x00]))
    assert.equal(encodeFrame(OP_BINARY, new Uint8Array([9, 8])).byteLength, 4)
    assert.equal(encodeCloseFrame(1000).byteLength, 4)
    assert.equal(encodeCloseFrame(1000, new Uint8Array([65, 66])).byteLength, 6)

    const pf1 = preframeMessage('hello')
    assert.equal(pf1[PREFRAMED], true)
    assert.equal(pf1[0], 0x81)

    const pf2 = preframeMessage('part', { fin: false })
    assert.equal(pf2[0], 0x01)
  })

  yield test`FrameParser parses 7-bit, 16-bit, and 64-bit frames across 1-byte trickles and zero-copy batches`(() => {
    const parser = new FrameParser()
    const got = []

    const pSmall = new Uint8Array([1, 2, 3])
    const pMed = new Uint8Array(300).fill(0x42)
    const pBig = new Uint8Array(66000).fill(0x7a)

    const f1 = buildClientFrame({ opcode: OP_BINARY, payload: pSmall })
    const f2 = buildClientFrame({ opcode: OP_BINARY, payload: pMed })
    const f3 = buildClientFrame({ opcode: OP_BINARY, payload: pBig })

    // Trickle f1 and f2 header boundaries to exercise partial header waits (avail < 2, < 4, < 10, < frameLen)
    assert.equal(parser.push(f1.subarray(0, 1), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(parser.push(f1.subarray(1, 4), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(parser.push(f1.subarray(4), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(got.length, 1)
    assert.deepEqual(got[0].p, pSmall)

    assert.equal(parser.push(f2.subarray(0, 3), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(parser.push(f2.subarray(3), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(got.length, 2)
    assert.deepEqual(got[1].p, pMed)

    assert.equal(parser.push(f3.subarray(0, 6), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(parser.push(f3.subarray(6), (fin, op, p) => { got.push({ fin, op, p: p.slice() }) }), 0)
    assert.equal(got.length, 3)
    assert.deepEqual(got[2].p, pBig)

    // 3-part fragmented message + interleaved Pong + early stop when onFrame returns false
    const fragA = buildClientFrame({ fin: false, opcode: OP_TEXT, payload: new Uint8Array([65]) })
    const fragB = buildClientFrame({ fin: false, opcode: OP_CONTINUATION, payload: new Uint8Array([66]) })
    const pong = buildClientFrame({ fin: true, opcode: OP_PONG, payload: new Uint8Array([1]) })
    const fragC = buildClientFrame({ fin: true, opcode: OP_CONTINUATION, payload: new Uint8Array([67]) })
    const extra = buildClientFrame({ fin: true, opcode: OP_TEXT, payload: new Uint8Array([68]) })

    const batch = new Uint8Array(fragA.length + fragB.length + pong.length + fragC.length + extra.length)
    let o = 0
    for (const part of [fragA, fragB, pong, fragC, extra]) {
      batch.set(part, o)
      o += part.length
    }

    const events = []
    assert.equal(
      parser.push(batch, (fin, op, p) => {
        events.push({ fin, op, p: p.slice() })
        if (fin && op === OP_CONTINUATION) return false
        return true
      }),
      0
    )
    assert.equal(events.length, 4)
  })

  yield test`FrameParser rejects all RFC 6455 protocol errors (1002) and maxPayload bombs (1009) pre-allocation`(() => {
  // 1. RSV bit set
    assert.equal(new FrameParser().push(buildClientFrame({ rsv: 1 }), () => {}), 1002)
    // 2. Unmasked client frame
    assert.equal(new FrameParser().push(buildClientFrame({ masked: false }), () => {}), 1002)
    // 3. Unknown opcodes 0x03 and 0x0b
    assert.equal(new FrameParser().push(buildClientFrame({ opcode: 0x03 }), () => {}), 1002)
    assert.equal(new FrameParser().push(buildClientFrame({ opcode: 0x0b }), () => {}), 1002)
    // 4. Control frame fragmented or >= 126 bytes
    assert.equal(new FrameParser().push(buildClientFrame({ fin: false, opcode: OP_PING }), () => {}), 1002)
    assert.equal(new FrameParser().push(buildClientFrame({ opcode: OP_PING, payload: new Uint8Array(126) }), () => {}), 1002)
    // 5. 64-bit length > Number.MAX_SAFE_INTEGER / MSB set (only 10-byte header needed!)
    const bomb64 = new Uint8Array([0x82, 0xff, 0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    assert.equal(new FrameParser().push(bomb64, () => {}), 1002)
    // 6. Unexpected continuation when no fragmented message active
    assert.equal(new FrameParser().push(buildClientFrame({ opcode: OP_CONTINUATION }), () => {}), 1002)
    // 7. New data frame while fragmented message still active
    const pFrag = new FrameParser()
    assert.equal(pFrag.push(buildClientFrame({ fin: false, opcode: OP_TEXT, payload: new Uint8Array([65]) }), () => {}), 0)
    assert.equal(pFrag.push(buildClientFrame({ fin: true, opcode: OP_TEXT, payload: new Uint8Array([66]) }), () => {}), 1002)
    // 8. Single frame > maxPayload -> 1009
    assert.equal(new FrameParser(10).push(buildClientFrame({ opcode: OP_BINARY, payload: new Uint8Array(11) }), () => {}), 1009)
    // 9. Cumulative fragments > maxPayload -> 1009
    const pLim = new FrameParser(10)
    assert.equal(pLim.push(buildClientFrame({ fin: false, opcode: OP_BINARY, payload: new Uint8Array(6) }), () => {}), 0)
    assert.equal(pLim.push(buildClientFrame({ fin: true, opcode: OP_CONTINUATION, payload: new Uint8Array(5) }), () => {}), 1009)
  })

  yield test`FrameParser O(N) chunk-queue handles 256 KiB frame trickled in 512 B chunks and straddled 0-byte frames`(() => {
    const parser = new FrameParser()
    assert.equal(parser.push(new Uint8Array(0), () => {}), 0)

    // Straddled 0-byte frame (hits #consume(0, true) EMPTY path)
    const emptyFrame = buildClientFrame({ opcode: OP_BINARY, payload: new Uint8Array(0) })
    let gotEmpty = null
    assert.equal(parser.push(emptyFrame.subarray(0, 2), () => {}), 0)
    assert.equal(parser.push(emptyFrame.subarray(2), (_fin, _op, p) => { gotEmpty = p }), 0)
    assert.equal(gotEmpty.byteLength, 0)

    // 256 KiB frame trickled in 512 B chunks: O(N) linear time (< 50ms) and single flatten allocation
    const size = 262144
    const expected = new Uint8Array(size)
    for (let i = 0; i < size; i++) expected[i] = (i * 31 + 7) & 0xff
    const wire = buildClientFrame({ opcode: OP_BINARY, payload: expected })

    let received = null
    const heapBefore = process.memoryUsage().heapUsed
    const t0 = performance.now()
    for (let off = 0; off < wire.byteLength; off += 512) {
      const slice = wire.subarray(off, Math.min(wire.byteLength, off + 512))
      assert.equal(parser.push(slice, (_fin, _op, p) => { received = p }), 0)
    }
    const elapsedMs = performance.now() - t0
    const heapDelta = process.memoryUsage().heapUsed - heapBefore

    assert.deepEqual(received, expected)
    assert.ok(elapsedMs < 50, `Expected linear O(N) trickle < 50ms, took ${elapsedMs.toFixed(2)}ms`)
    assert.ok(heapDelta < 4 * 1024 * 1024, `Expected bounded O(N) memory delta, got ${heapDelta} bytes`)
  })
}
