import { test } from 'yieldx'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { WebSocketConnection } from '../src/connection.js'
import {
  OP_BINARY,
  OP_CLOSE,
  OP_CONTINUATION,
  OP_PING,
  OP_PONG,
  OP_TEXT,
  preframeMessage
} from '../src/frame.js'
import { buildClientFrame } from './frame-helpers.js'

function makeVirtualSocket () {
  const sock = Object.assign(new EventEmitter(), {
    writableLength: 0,
    remoteAddress: '127.0.0.1',
    destroyed: false,
    ended: false,
    corked: 0,
    corkHistory: [],
    writes: [],
    setNoDelay () {},
    cork () {
      this.corked++
      this.corkHistory.push('cork')
    },
    uncork () {
      this.corked--
      this.corkHistory.push('uncork')
    },
    write (chunk, cb) {
      this.writes.push(chunk)
      if (typeof cb === 'function') cb(null)
      return true
    },
    end (chunk, cb) {
      if (chunk) this.writes.push(chunk)
      this.ended = true
      if (typeof cb === 'function') cb()
      this.destroy()
    },
    destroy () {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('close')
    }
  })
  return sock
}

export default function * () {
  yield test`WebSocketConnection properties, feedHead, send (small, large corked, preframed), ping/pong, drain`(() => {
    const sock = makeVirtualSocket()
    sock.writableLength = 42
    const ws = new WebSocketConnection(sock)

    assert.equal(WebSocketConnection.CONNECTING, 0)
    assert.equal(WebSocketConnection.OPEN, 1)
    assert.equal(WebSocketConnection.CLOSING, 2)
    assert.equal(WebSocketConnection.CLOSED, 3)
    assert.equal(ws.readyState, 1)
    assert.equal(ws.protocol, '')
    assert.equal(ws.bufferedAmount, 42)
    assert.equal(ws.remoteAddress, '127.0.0.1')

    // feedHead empty/null no-op vs actual frame
    ws.feedHead(null)
    ws.feedHead(new Uint8Array(0))
    const msgs = []
    ws.on('message', (data, isBinary) => msgs.push({ data, isBinary }))

    // Feed offset subarray view to verify zero-copy byteOffset handling
    const rawHead = buildClientFrame({ opcode: OP_TEXT, payload: new TextEncoder().encode('head-ok') })
    const padded = new Uint8Array(rawHead.length + 6)
    padded.set(rawHead, 3)
    ws.feedHead(padded.subarray(3, 3 + rawHead.length))
    assert.deepEqual(msgs, [{ data: 'head-ok', isBinary: false }])

    // Small send with callback as 2nd arg + options fin:false
    let sentCb = false
    ws.send('tiny', () => { sentCb = true })
    assert.equal(sentCb, true)
    ws.send('frag', { fin: false })

    // Large send (> 1024 bytes) triggers cork() + header + payload + uncork()
    const big = new Uint8Array(2048).fill(7)
    ws.send(big)
    assert.deepEqual(sock.corkHistory, ['cork', 'uncork'])

    // Pre-framed sends (via symbol, via options.preframed, and invalid preframed type)
    ws.send(preframeMessage('pre-1'))
    ws.send(new Uint8Array([0x81, 0x00]), { preframed: true })
    assert.throws(() => ws.send('not-u8', { preframed: true }), TypeError)

    // Outbound ping & pong (empty default, custom payload, > 125 RangeError)
    assert.equal(ws.ping(), true)
    assert.equal(ws.pong('ok'), true)
    assert.throws(() => ws.ping(new Uint8Array(126)), RangeError)
    assert.throws(() => ws.pong(new Uint8Array(126)), RangeError)

    // Drain event forwarding
    let drained = false
    ws.on('drain', () => { drained = true })
    sock.emit('drain')
    assert.equal(drained, true)

    // Dispose closes & subsequent terminate() / send() / ping() handle CLOSED state
    ws[Symbol.dispose]()
    assert.equal(ws.readyState, 3)
    ws.terminate()
    assert.equal(ws.ping(), false)
    assert.throws(() => ws.send('after-close'), /not open/)
    let closedErr = null
    ws.send('after-close', (err) => { closedErr = err })
    assert.ok(closedErr instanceof Error)
  })

  yield test`WebSocketConnection fragmented text & binary, interleaved ping/pong, and streaming 1007 fast-fail`(() => {
    const sock = makeVirtualSocket()
    const ws = new WebSocketConnection(sock, { maxPayload: 4096, protocol: 'chat.v1' })
    assert.equal(ws.protocol, 'chat.v1')

    const inbox = []
    const pings = []
    const pongs = []
    ws.on('message', (data, isBinary) => inbox.push({ data, isBinary }))
    ws.on('ping', (d) => pings.push(d))
    ws.on('pong', (d) => pongs.push(d))

    // Multi-fragment text ('hi!') + interleaved Ping + Pong
    sock.emit('data', buildClientFrame({ fin: false, opcode: OP_TEXT, payload: new TextEncoder().encode('hi') }))
    sock.emit('data', buildClientFrame({ fin: true, opcode: OP_PING, payload: new Uint8Array([9]) }))
    sock.emit('data', buildClientFrame({ fin: true, opcode: OP_PONG, payload: new Uint8Array([8]) }))
    sock.emit('data', buildClientFrame({ fin: true, opcode: OP_CONTINUATION, payload: new TextEncoder().encode('!') }))

    assert.deepEqual(inbox[0], { data: 'hi!', isBinary: false })
    assert.equal(pings.length, 1)
    assert.equal(pongs.length, 1)

    // Unfragmented & multi-fragment binary
    sock.emit('data', buildClientFrame({ fin: true, opcode: OP_BINARY, payload: new Uint8Array([1, 2]) }))
    sock.emit('data', buildClientFrame({ fin: false, opcode: OP_BINARY, payload: new Uint8Array([3, 4]) }))
    sock.emit('data', buildClientFrame({ fin: true, opcode: OP_CONTINUATION, payload: new Uint8Array([5]) }))

    assert.deepEqual(inbox[1], { data: new Uint8Array([1, 2]), isBinary: true })
    assert.equal(inbox[1].data.buffer.byteLength, 2) // default slices out of TCP slab!
    assert.deepEqual(inbox[2], { data: new Uint8Array([3, 4, 5]), isBinary: true })

    // Verify zeroCopyBinary: true opt-in preserves zero-copy subarray over backing slab
    const zcSock = makeVirtualSocket()
    const zcWs = new WebSocketConnection(zcSock, { zeroCopyBinary: true })
    const slab = new Uint8Array(4096)
    const fBin = buildClientFrame({ fin: true, opcode: OP_BINARY, payload: new Uint8Array([9, 8, 7]) })
    slab.set(fBin, 64)
    let zcData = null
    zcWs.on('message', (d) => { zcData = d })
    zcSock.emit('data', slab.subarray(64, 64 + fBin.byteLength))
    assert.equal(zcData.buffer, slab.buffer)
    assert.deepEqual(zcData, new Uint8Array([9, 8, 7]))
    zcWs.terminate()

    // Invalid UTF-8 on leading fragment (FIN=0) immediately fails with 1007!
    let closedCode = 0
    ws.on('close', (code) => { closedCode = code })
    sock.emit('data', buildClientFrame({ fin: false, opcode: OP_TEXT, payload: new Uint8Array([0xff]) }))
    assert.equal(closedCode, 1007)
    // Trailing data after failure is ignored cleanly
    sock.emit('data', buildClientFrame({ fin: true, opcode: OP_TEXT, payload: new Uint8Array([65]) }))
  })

  yield test`WebSocketConnection close handshake variants, close validation, and error/end events`(() => {
  // 1. Empty close frame -> reports 1005 locally
    {
      const s = makeVirtualSocket()
      const ws = new WebSocketConnection(s)
      let got = null
      ws.on('close', (code, reason) => { got = { code, reason } })
      s.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array(0) }))
      assert.deepEqual(got, { code: 1005, reason: '' })
    }

    // 2. 2-byte close frame without reason (1000)
    {
      const s = makeVirtualSocket()
      const ws = new WebSocketConnection(s)
      let got = null
      ws.on('close', (code, reason) => { got = { code, reason } })
      s.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array([0x03, 0xe8]) }))
      assert.deepEqual(got, { code: 1000, reason: '' })
    }

    // 3. 1-byte close frame & forbidden wire close code 1005 -> fail 1002
    {
      const s = makeVirtualSocket()
      const ws = new WebSocketConnection(s)
      let codeOut = 0
      ws.on('close', (c) => { codeOut = c })
      s.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array([1]) }))
      assert.equal(codeOut, 1002)

      const sBadCode = makeVirtualSocket()
      const wsBadCode = new WebSocketConnection(sBadCode)
      let badCodeOut = 0
      wsBadCode.on('close', (c) => { badCodeOut = c })
      sBadCode.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array([0x03, 0xed]) }))
      assert.equal(badCodeOut, 1002)
    }

    // 4. Invalid UTF-8 in close reason -> fails 1007
    {
      const s = makeVirtualSocket()
      const ws = new WebSocketConnection(s)
      let codeOut = 0
      ws.on('close', (c) => { codeOut = c })
      s.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array([0x03, 0xe8, 0xff]) }))
      assert.equal(codeOut, 1007)
    }

    // 5. Server-initiated ws.close() + Ping while CLOSING (no auto-pong) + client Close reply
    {
      const s = makeVirtualSocket()
      const ws = new WebSocketConnection(s)
      assert.throws(() => ws.close(1005), RangeError)
      assert.throws(() => ws.close(1000, 'x'.repeat(124)), RangeError)

      ws.close() // default 1000, ''
      assert.equal(ws.readyState, 2)
      ws.close(1000, 'ignored-second-close') // no-op when already CLOSING

      const writeCountAfterClose = s.writes.length
      let lateMsg = false
      ws.on('message', () => { lateMsg = true })
      // Incoming data frames after closeSent === true are ignored
      s.emit('data', buildClientFrame({ opcode: OP_TEXT, payload: new Uint8Array([65]) }))
      assert.equal(lateMsg, false)
      s.emit('data', buildClientFrame({ opcode: OP_PING, payload: new Uint8Array([1]) }))
      assert.equal(s.writes.length, writeCountAfterClose) // no auto-pong in CLOSING state!

      s.emit('data', buildClientFrame({ opcode: OP_CLOSE, payload: new Uint8Array([0x03, 0xe8]) }))
      assert.equal(ws.readyState, 3)
    }

    // 5b. Deterministic 0ms fake-timer close handshake timeout & closeTimeoutMs: 0 disable
    {
      const scheduled = new Map()
      let nextId = 1
      const fakeTimers = {
        setTimeout (fn, ms) {
          const id = nextId++
          scheduled.set(id, { fn, ms })
          return id
        },
        clearTimeout (id) {
          scheduled.delete(id)
        }
      }

      const sHang = makeVirtualSocket()
      const wsHang = new WebSocketConnection(sHang, { closeTimeoutMs: 2500, timers: fakeTimers })
      let hangCloseCode = 0
      wsHang.on('close', (code) => { hangCloseCode = code })
      wsHang.close(1000, 'timeout-test')
      assert.equal(wsHang.readyState, 2)
      assert.equal(scheduled.size, 1)
      const [[, entry]] = scheduled
      assert.equal(entry.ms, 2500)

      // Trigger fake clock synchronously (0ms wall-clock sleep)
      entry.fn()
      assert.equal(wsHang.readyState, 3)
      assert.equal(hangCloseCode, 1000)
      assert.equal(scheduled.size, 0)

      const sNoTimer = makeVirtualSocket()
      const wsNoTimer = new WebSocketConnection(sNoTimer, { closeTimeoutMs: 0, timers: fakeTimers })
      wsNoTimer.close(1000)
      assert.equal(scheduled.size, 0)
      wsNoTimer.terminate()
    }

    // 6. Server-initiated ws.close(1000, 'bye') followed by protocol error from client -> immediate terminate
    {
      const s = makeVirtualSocket()
      const ws = new WebSocketConnection(s)
      ws.close(1000, 'bye')
      s.emit('data', buildClientFrame({ opcode: OP_TEXT, masked: false, payload: new Uint8Array([65]) }))
      assert.equal(ws.readyState, 3)
    }

    // 7. Socket 'end' and 'error' (with and without 'error' listener)
    {
      const s1 = makeVirtualSocket()
      const ws1 = new WebSocketConnection(s1)
      s1.emit('end')
      assert.equal(ws1.readyState, 3)

      const s2 = makeVirtualSocket()
      const ws2 = new WebSocketConnection(s2)
      s2.emit('error', new Error('reset-no-listener'))
      assert.equal(ws2.readyState, 3)

      const s3 = makeVirtualSocket()
      const ws3 = new WebSocketConnection(s3)
      let caught = null
      ws3.on('error', (e) => { caught = e })
      s3.emit('error', new Error('boom'))
      assert.equal(caught.message, 'boom')
      assert.equal(ws3.readyState, 3)
    }

    // 8. 1009 maxPayload fast-fail with and without 'error' listener
    {
      const sNoListener = makeVirtualSocket()
      const wsNoListener = new WebSocketConnection(sNoListener, { maxPayload: 4 })
      let closeNoListener = 0
      wsNoListener.on('close', (c) => { closeNoListener = c })
      sNoListener.emit('data', buildClientFrame({ opcode: OP_BINARY, payload: new Uint8Array(8) }))
      assert.equal(closeNoListener, 1009)

      const sWithListener = makeVirtualSocket()
      const wsWithListener = new WebSocketConnection(sWithListener, { maxPayload: 4 })
      let maxErr = null
      let closeWithListener = 0
      wsWithListener.on('error', (e) => { maxErr = e })
      wsWithListener.on('close', (c) => { closeWithListener = c })
      sWithListener.emit('data', buildClientFrame({ opcode: OP_BINARY, payload: new Uint8Array(8) }))
      assert.ok(maxErr instanceof RangeError)
      assert.equal(maxErr.code, 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')
      assert.equal(closeWithListener, 1009)
    }
  })
}
