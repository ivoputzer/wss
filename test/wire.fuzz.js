import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { fuzz, test } from 'yieldx'
import { WebSocketConnection } from '../src/connection.js'
import {
  FrameParser,
  OP_CLOSE,
  OP_CONTINUATION,
  OP_PING,
  OP_PONG,
  OP_TEXT
} from '../src/frame.js'
import { buildClientFrame } from './frame-helpers.js'

function createPrng (seed) {
  let s = seed >>> 0
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return s >>> 0
  }
}

function makeFuzzSocket () {
  return Object.assign(new EventEmitter(), {
    writableLength: 0,
    remoteAddress: '127.0.0.1',
    destroyed: false,
    setNoDelay () {},
    cork () {},
    uncork () {},
    write (_chunk, cb) {
      if (typeof cb === 'function') cb(null)
      return true
    },
    end (_chunk, cb) {
      if (typeof cb === 'function') cb()
      this.destroy()
    },
    destroy () {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('close')
    }
  })
}

export default function * wireFuzzSuite () {
  const batchSeeds = Array.from({ length: 10 }, (_, i) => 0x1337c0de + i * 104729)

  yield * fuzz(
    batchSeeds,
    (seed) => `1,200 mutated/bitflipped/truncated wire frames (batch seed=0x${(seed >>> 0).toString(16)})`,
    (seed) => {
      const rng = createPrng(seed)
      const heapBefore = process.memoryUsage().heapUsed

      for (let i = 0; i < 1200; i++) {
        const sock = makeFuzzSocket()
        const ws = new WebSocketConnection(sock, { maxPayload: 4096 })
        let closeCode = 0
        ws.on('close', (code) => { closeCode = code })
        ws.on('message', () => {})

        const len = rng() % 192
        const raw = new Uint8Array(len)
        for (let j = 0; j < len; j++) raw[j] = rng() & 0xff

        // Inject structured bitflipped headers & 64-bit length bombs 50% of the time
        if ((i & 1) === 0 && len >= 2) {
          raw[1] |= 0x80 // set mask bit to reach deep frame / UTF-8 / close-code paths
          if (i % 6 === 0 && len >= 14) {
            raw[0] = 0x82
            raw[1] = 0xff // 64-bit length bomb!
          }
        }

        // Feed in random TCP trickle slices
        let off = 0
        while (off < len && ws.readyState !== 3) {
          const step = 1 + (rng() % 23)
          const slice = raw.subarray(off, Math.min(len, off + step))
          sock.emit('data', slice)
          off += step
        }

        if (ws.readyState !== 3) {
          ws.terminate()
        }
        assert.ok(closeCode >= 1000 && closeCode <= 4999)
      }

      const heapDelta = process.memoryUsage().heapUsed - heapBefore
      assert.ok(heapDelta < 64 * 1024 * 1024, `Heap grew excessively: ${heapDelta} bytes`)
    }
  )

  yield test`1,000 random split multi-byte UTF-8 fragment streams with interleaved Ping/Pong`(() => {
    const rng = createPrng(0x5eedcafe)
    const alphabet = ['A', 'z', 'ä', 'ö', 'ü', '€', '₿', '—', '🚀', '🧪', '𝄞', '⚡']
    const enc = new TextEncoder()

    for (let round = 0; round < 1000; round++) {
      let str = ''
      const charCount = 1 + (rng() % 40)
      for (let c = 0; c < charCount; c++) {
        str += alphabet[rng() % alphabet.length]
      }
      const bytes = enc.encode(str)

      // Slice UTF-8 bytes at arbitrary mid-codepoint offsets into 1..5 fragments
      const cuts = [0]
      let cursor = 0
      while (cursor < bytes.length) {
        cursor = Math.min(bytes.length, cursor + 1 + (rng() % 11))
        cuts.push(cursor)
      }
      if (cuts.length === 1) cuts.push(0)

      const wireChunks = []
      for (let f = 0; f < cuts.length - 1; f++) {
        const fin = f === cuts.length - 2
        const opcode = f === 0 ? OP_TEXT : OP_CONTINUATION
        const mask = new Uint8Array([rng() & 0xff, rng() & 0xff, rng() & 0xff, rng() & 0xff])
        wireChunks.push(buildClientFrame({
          fin,
          opcode,
          mask,
          payload: bytes.subarray(cuts[f], cuts[f + 1])
        }))
        if (!fin && (rng() & 1) === 1) {
          const ctrlOp = (rng() & 1) === 0 ? OP_PING : OP_PONG
          wireChunks.push(buildClientFrame({
            fin: true,
            opcode: ctrlOp,
            mask,
            payload: new Uint8Array([rng() & 0xff, rng() & 0xff])
          }))
        }
      }

      const totalLen = wireChunks.reduce((n, b) => n + b.length, 0)
      const stream = new Uint8Array(totalLen)
      let o = 0
      for (const b of wireChunks) {
        stream.set(b, o)
        o += b.length
      }

      const sock = makeFuzzSocket()
      const ws = new WebSocketConnection(sock)
      let received = null
      ws.on('message', (msg, isBinary) => {
        assert.equal(isBinary, false)
        received = msg
      })

      // Feed across misaligned subarray slices
      let pos = 0
      while (pos < stream.length) {
        const step = 1 + (rng() % 17)
        sock.emit('data', stream.subarray(pos, Math.min(stream.length, pos + step)))
        pos += step
      }
      assert.equal(received, str)
      ws.terminate()
    }
  })

  yield test`malformed UTF-8 byte sequences (overlongs, surrogates, truncated multi-byte, > U+10FFFF) always fail 1007`(() => {
    const invalidSequences = [
      [new Uint8Array([0x80])],
      [new Uint8Array([0xbf])],
      [new Uint8Array([0xc0, 0xaf])],
      [new Uint8Array([0xe0, 0x80, 0xaf])],
      [new Uint8Array([0xed, 0xa0, 0x80])], // UTF-16 high surrogate U+D800
      [new Uint8Array([0xed, 0xbf, 0xbf])], // UTF-16 low surrogate U+DFFF
      [new Uint8Array([0xf4, 0x90, 0x80, 0x80])], // > U+10FFFF
      [new Uint8Array([0xf0, 0x9f]), new Uint8Array(0)], // truncated 4-byte emoji + empty FIN=1!
      [new Uint8Array([0xe2, 0x82]), new Uint8Array([0x41])] // incomplete € followed by ASCII 'A'
    ]

    for (const frags of invalidSequences) {
      const sock = makeFuzzSocket()
      const ws = new WebSocketConnection(sock)
      let codeOut = 0
      ws.on('close', (c) => { codeOut = c })

      for (let i = 0; i < frags.length; i++) {
        if (ws.readyState !== 1) break
        sock.emit('data', buildClientFrame({
          fin: i === frags.length - 1,
          opcode: i === 0 ? OP_TEXT : OP_CONTINUATION,
          payload: frags[i]
        }))
      }
      assert.equal(codeOut, 1007)
    }

    // Direct 64-bit length bomb header matrix on FrameParser -> zero allocation, instant 1002 or 1009
    const bombs = [
      { hdr: [0x82, 0xff, 0x80, 0, 0, 0, 0, 0, 0, 1], expected: 1002 },
      { hdr: [0x82, 0xff, 0x00, 0x20, 0, 0, 0, 0, 0, 0], expected: 1002 },
      { hdr: [0x82, 0xff, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], expected: 1009 }
    ]
    for (const { hdr, expected } of bombs) {
      assert.equal(new FrameParser(1024).push(new Uint8Array(hdr), () => {}), expected)
    }

    // Close frame reason invalid UTF-8 fuzz
    const sClose = makeFuzzSocket()
    const wsClose = new WebSocketConnection(sClose)
    let cCode = 0
    wsClose.on('close', (c) => { cCode = c })
    sClose.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array([0x03, 0xe8, 0xc0, 0xaf]) }))
    assert.equal(cCode, 1007)
  })
}
