import { test } from 'yieldx'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { computeAcceptKey, performHandshake } from '../src/handshake.js'

const VALID_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const RFC_ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='

function makeMockSocket (destroyed = false) {
  return Object.assign(new EventEmitter(), {
    destroyed,
    noDelay: false,
    writes: [],
    setNoDelay (v) { this.noDelay = v },
    write (chunk) { this.writes.push(chunk) },
    destroy () { this.destroyed = true }
  })
}

function makeReq (overrides = {}, headerOverrides = {}) {
  return {
    method: 'GET',
    httpVersion: '1.1',
    url: '/ws?room=1',
    ...overrides,
    headers: {
      upgrade: 'websocket',
      connection: 'keep-alive, Upgrade',
      'sec-websocket-version': '13',
      'sec-websocket-key': `  ${VALID_KEY}  `,
      ...headerOverrides
    }
  }
}

export default function * () {
  yield test`computeAcceptKey matches RFC 6455 §1.3 test vector`(() => {
    assert.equal(computeAcceptKey(VALID_KEY), RFC_ACCEPT)
  })

  yield test`performHandshake accepts HTTP/1.1 & HTTP/2.0 upgrades with default options`(() => {
    const sock1 = makeMockSocket()
    const res1 = performHandshake(makeReq(), sock1)
    assert.deepEqual(res1, { protocol: '' })
    assert.equal(sock1.noDelay, true)
    assert.ok(sock1.writes[0].includes(`Sec-WebSocket-Accept: ${RFC_ACCEPT}\r\n`))
    assert.ok(!sock1.writes[0].includes('Sec-WebSocket-Protocol:'))

    const sock2 = makeMockSocket()
    const res2 = performHandshake(makeReq({ httpVersion: '2.0' }), sock2)
    assert.deepEqual(res2, { protocol: '' })

    const destroyedSock = makeMockSocket(true)
    assert.equal(performHandshake(makeReq(), destroyedSock), null)
    assert.equal(destroyedSock.writes.length, 0)
  })

  yield test`performHandshake rejects invalid method, HTTP version, Upgrade, Connection, Version, and Key`(() => {
    const cases400 = [
      makeReq({ method: 'POST' }),
      makeReq({ httpVersion: null }),
      makeReq({ httpVersion: '1' }),
      makeReq({ httpVersion: '0.9' }),
      makeReq({ httpVersion: '1.0' }),
      makeReq({}, { upgrade: undefined }),
      makeReq({}, { upgrade: 'h2c' }),
      makeReq({}, { connection: undefined }),
      makeReq({}, { connection: 'keep-alive' }),
      makeReq({}, { 'sec-websocket-version': undefined }),
      makeReq({}, { 'sec-websocket-key': undefined }),
      makeReq({}, { 'sec-websocket-key': 'too-short==' })
    ]

    for (const req of cases400) {
      const sock = makeMockSocket()
      assert.equal(performHandshake(req, sock), null)
      assert.equal(sock.destroyed, true)
      assert.ok(sock.writes[0].startsWith('HTTP/1.1 400 Bad Request'))
      // Abrupt EPIPE / ECONNRESET after rejection write must never throw unhandled 'error'
      assert.doesNotThrow(() => sock.emit('error', new Error('EPIPE')))
    }

    const sock426 = makeMockSocket()
    assert.equal(performHandshake(makeReq({}, { 'sec-websocket-version': '8' }), sock426), null)
    assert.equal(sock426.destroyed, true)
    assert.ok(sock426.writes[0].startsWith('HTTP/1.1 426 Upgrade Required'))
    assert.ok(sock426.writes[0].includes('Sec-WebSocket-Version: 13'))
  })

  yield test`performHandshake enforces options.path (404), verifyOrigin (403), and subprotocols`(() => {
    const sMatchQuery = makeMockSocket()
    assert.deepEqual(performHandshake(makeReq({ url: '/ws?x=1' }), sMatchQuery, { path: '/ws' }), { protocol: '' })

    const sMatchExact = makeMockSocket()
    assert.deepEqual(performHandshake(makeReq({ url: '/ws' }), sMatchExact, { path: '/ws' }), { protocol: '' })

    const sDefaultUrl = makeMockSocket()
    assert.deepEqual(performHandshake(makeReq({ url: undefined }), sDefaultUrl, { path: '/' }), { protocol: '' })

    const sEmptyUrl = makeMockSocket()
    assert.deepEqual(performHandshake(makeReq({ url: '' }), sEmptyUrl, { path: '/' }), { protocol: '' })

    // Absolute-form HTTP request URIs (RFC 9112 §3.2.2)
    const sAbsPath = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({ url: 'http://127.0.0.1:8080/ws?token=1' }), sAbsPath, { path: '/ws' }),
      { protocol: '' }
    )

    const sAbsRoot = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({ url: 'http://127.0.0.1:8080?token=1' }), sAbsRoot, { path: '/' }),
      { protocol: '' }
    )

    const sAsterisk = makeMockSocket()
    assert.equal(performHandshake(makeReq({ url: '*' }), sAsterisk, { path: '/ws' }), null)
    assert.ok(sAsterisk.writes[0].startsWith('HTTP/1.1 404 Not Found'))

    const s404 = makeMockSocket()
    assert.equal(performHandshake(makeReq({ url: '/other' }), s404, { path: '/ws' }), null)
    assert.ok(s404.writes[0].startsWith('HTTP/1.1 404 Not Found'))

    const s403 = makeMockSocket()
    assert.equal(
      performHandshake(makeReq({}, { origin: 'https://evil.test' }), s403, {
        verifyOrigin: (origin) => origin === 'https://good.test'
      }),
      null
    )
    assert.ok(s403.writes[0].startsWith('HTTP/1.1 403 Forbidden'))

    const s200Origin = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({}, { origin: 'https://good.test' }), s200Origin, {
        verifyOrigin: (origin) => origin === 'https://good.test'
      }),
      { protocol: '' }
    )

    // Subprotocol negotiation: Array, Set, selector fn (string & non-string), no match, invalid token
    const sArr = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({}, { 'sec-websocket-protocol': 'v1, v2' }), sArr, { subprotocols: ['v2'] }),
      { protocol: 'v2' }
    )
    assert.ok(sArr.writes[0].includes('Sec-WebSocket-Protocol: v2\r\n'))

    const sSetNoMatch = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({}, { 'sec-websocket-protocol': 'v3' }), sSetNoMatch, { subprotocols: new Set(['v1']) }),
      { protocol: '' }
    )

    const sFnPick = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({}, { 'sec-websocket-protocol': 'a, b' }), sFnPick, { subprotocols: (list) => list[1] }),
      { protocol: 'b' }
    )

    const sFnNone = makeMockSocket()
    assert.deepEqual(
      performHandshake(makeReq({}, { 'sec-websocket-protocol': 'a' }), sFnNone, { subprotocols: () => false }),
      { protocol: '' }
    )

    for (const emptyReturn of ['', null, undefined]) {
      const sEmpty = makeMockSocket()
      assert.deepEqual(
        performHandshake(makeReq({}, { 'sec-websocket-protocol': 'a' }), sEmpty, { subprotocols: () => emptyReturn }),
        { protocol: '' }
      )
    }

    // Selector returning non-string, CRLF header injection, or unoffered protocol -> rejected 400
    for (const badPick of [42, 'a\r\nX-Injected: 1', 'not-offered']) {
      const sBadPick = makeMockSocket()
      assert.equal(
        performHandshake(makeReq({}, { 'sec-websocket-protocol': 'a, b' }), sBadPick, { subprotocols: () => badPick }),
        null
      )
      assert.ok(sBadPick.writes[0].startsWith('HTTP/1.1 400 Bad Request'))
    }

    const sBadToken = makeMockSocket()
    assert.equal(
      performHandshake(makeReq({}, { 'sec-websocket-protocol': 'bad token!' }), sBadToken, { subprotocols: ['v1'] }),
      null
    )
    assert.ok(sBadToken.writes[0].startsWith('HTTP/1.1 400 Bad Request'))
  })
}
