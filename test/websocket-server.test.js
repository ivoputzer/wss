import { test } from 'yieldx'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  WebSocketConnection,
  WebSocketServer,
  createServer,
  createServerFrom,
  preframeMessage
} from '../src/index.js'
import { defaultHttpHandler } from '../src/server.js'

const VALID_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

function makeMockHttpServer (listening = false) {
  return Object.assign(new EventEmitter(), {
    listening,
    listenCalls: [],
    addr: { address: '127.0.0.1', family: 'IPv4', port: 9090 },
    listen (...args) {
      this.listening = true
      this.listenCalls.push(args)
      const last = args.at(-1)
      if (typeof last === 'function') last()
      return this
    },
    address () {
      return this.addr
    },
    close (cb) {
      this.listening = false
      if (typeof cb === 'function') cb()
    }
  })
}

function makeMockSocket () {
  return Object.assign(new EventEmitter(), {
    writableLength: 0,
    destroyed: false,
    writes: [],
    setNoDelay () {},
    cork () {},
    uncork () {},
    write (chunk, cb) {
      this.writes.push(chunk)
      if (typeof cb === 'function') cb()
      return true
    },
    end (chunk) {
      if (chunk) this.writes.push(chunk)
      this.destroy()
    },
    destroy () {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('close')
    }
  })
}

function makeSelfSignedTls () {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }))
  const encLen = (n) => n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff]
  const wrap = (tag, body) => new Uint8Array([tag, ...encLen(body.length), ...body])
  const seq = (...items) => {
    const flat = new Uint8Array(items.reduce((n, a) => n + a.length, 0))
    let o = 0
    for (const a of items) { flat.set(a, o); o += a.length }
    return wrap(0x30, flat)
  }
  const alg = new Uint8Array([0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
  const cn = seq(wrap(0x31, seq(new Uint8Array([0x06, 0x03, 0x55, 0x04, 0x03]), wrap(0x0c, new TextEncoder().encode('localhost')))))
  const t0 = wrap(0x17, new TextEncoder().encode('250101000000Z'))
  const t1 = wrap(0x17, new TextEncoder().encode('350101000000Z'))
  const tbs = seq(wrap(0xa0, new Uint8Array([0x02, 0x01, 0x02])), new Uint8Array([0x02, 0x01, 0x01]), alg, cn, seq(t0, t1), cn, spki)
  const sig = new Uint8Array(crypto.sign('sha256', tbs, privateKey))
  const certDer = seq(tbs, alg, wrap(0x03, new Uint8Array([0x00, ...sig])))
  const cert = `-----BEGIN CERTIFICATE-----\n${Buffer.from(certDer).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert }
}

export default function * () {
  yield test`Public exports, constructor validation, defaultHttpHandler, and TLS auto-selection`(() => {
    assert.equal(typeof WebSocketConnection, 'function')
    assert.equal(typeof preframeMessage, 'function')

    assert.throws(() => new WebSocketServer(null), TypeError)
    assert.throws(() => new WebSocketServer({ server: makeMockHttpServer(), noServer: true }), TypeError)
    assert.throws(() => new WebSocketServer({ server: {} }), TypeError)
    assert.throws(() => createServerFrom(null), TypeError)
    assert.throws(() => createServerFrom({}), TypeError)

    // defaultHttpHandler responds 426 Upgrade Required (and empty body on HEAD)
    let status = 0
    let headers = null
    let body = ''
    defaultHttpHandler({}, {
      writeHead (s, h) { status = s; headers = h },
      end (b) { body = b }
    })
    assert.equal(status, 426)
    assert.equal(headers['content-type'], 'text/plain')
    assert.equal(headers['content-length'], '16')
    assert.equal(headers['sec-websocket-version'], '13')
    assert.equal(body, 'Upgrade Required')

    defaultHttpHandler({ method: 'HEAD' }, {
      writeHead (s, h) { status = s; headers = h },
      end (b) { body = b }
    })
    assert.equal(status, 426)
    assert.equal(headers['content-length'], '16')
    assert.equal(body, undefined)

    // createServer with function as first arg (HTTP) & with TLS { key, cert } + Symbol.dispose
    const wssHttp = createServer(() => {})
    assert.equal(wssHttp.clients.size, 0)
    wssHttp[Symbol.dispose]()

    const tls = makeSelfSignedTls()
    const wssTls = createServer({ key: tls.key, cert: tls.cert })
    assert.equal(wssTls.clients.size, 0)
    wssTls[Symbol.dispose]()
  })

  yield test`WebSocketServer upgrade lifecycle, zero-copy broadcast, listen signatures, error forwarding, and close()`(() => {
    const srv = makeMockHttpServer()
    let connected = 0
    const wss = createServerFrom(srv, { closeServer: true, backlog: 256 }, () => { connected++ })

    // Forward all listen() signatures & return this
    assert.equal(wss.listen(8080), wss)
    assert.equal(wss.listen(8080, () => {}), wss)
    assert.equal(wss.listen(8080, '127.0.0.1'), wss)
    assert.equal(wss.listen(8080, '127.0.0.1', () => {}), wss)
    assert.equal(wss.listen(8080, '127.0.0.1', 128, () => {}), wss)
    assert.equal(wss.listen('/tmp/fake.sock'), wss)
    assert.deepEqual(wss.address(), srv.addr)

    // Server error forwarding
    let serverErr = null
    wss.on('error', (e) => { serverErr = e })
    srv.emit('error', new Error('listen-fail'))
    assert.equal(serverErr.message, 'listen-fail')

    // Invalid upgrade returns null and does not add client
    const badSock = makeMockSocket()
    srv.emit('upgrade', { method: 'POST', httpVersion: '1.1', headers: {} }, badSock, new Uint8Array(0))
    assert.equal(wss.clients.size, 0)

    // Valid upgrades + zero-copy broadcast (both raw & already pre-framed, skipping non-OPEN clients)
    const req = {
      method: 'GET',
      httpVersion: '1.1',
      url: '/',
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-version': '13',
        'sec-websocket-key': VALID_KEY
      }
    }
    const s1 = makeMockSocket()
    const s2 = makeMockSocket()
    srv.emit('upgrade', req, s1, new Uint8Array(0))
    srv.emit('upgrade', req, s2, new Uint8Array(0))
    assert.equal(connected, 2)
    assert.equal(wss.clients.size, 2)

    assert.equal(wss.broadcast('hello-all'), 2)
    const pre = preframeMessage('preframed-broadcast')
    assert.equal(wss.broadcast(pre), 2)
    assert.equal(s1.writes.at(-1), s2.writes.at(-1)) // exact same Uint8Array reference written to both!

    // Backpressure threshold (maxBufferedAmount) + binary option skips stalled client s2
    s2.writableLength = 32768
    assert.equal(wss.broadcast('binary-tick', { maxBufferedAmount: 16384, binary: true }), 1)
    assert.equal(s1.writes.at(-1)[0], 0x82) // OP_BINARY
    s2.writableLength = 0

    // Put one client in CLOSING state -> broadcast writes only to remaining 1 OPEN client
    const [firstClient] = wss.clients
    firstClient.close(1000)
    assert.equal(wss.broadcast('only-open'), 1)

    // Close client removes it from clients Set
    s1.destroy()
    assert.equal(wss.clients.size, 1)

    // Close server (ownsServer && listening) terminates remaining clients & invokes callback; repeated close() is idempotent
    let closeCbRan = 0
    wss.close(() => { closeCbRan++ })
    wss.close(() => { closeCbRan++ })
    wss.close()
    assert.equal(closeCbRan, 2)
    assert.equal(wss.clients.size, 0)
    assert.equal(srv.listening, false)

    // createServerFrom with { closeServer: false } & listener teardown hygiene
    const extSrv = makeMockHttpServer(true)
    const wssExt = createServerFrom(extSrv, () => {}, { closeServer: false })
    assert.equal(extSrv.listenerCount('upgrade'), 1)
    assert.equal(extSrv.listenerCount('error'), 1)
    let extClosed = false
    wssExt.close(() => { extClosed = true })
    assert.equal(extClosed, true)
    assert.equal(extSrv.listening, true) // external server not closed when closeServer: false
    assert.equal(extSrv.listenerCount('upgrade'), 0)
    assert.equal(extSrv.listenerCount('error'), 0)

    // Calling handleUpgrade after close() destroys socket and returns null
    const postCloseSock = makeMockSocket()
    assert.equal(wssExt.handleUpgrade(req, postCloseSock, new Uint8Array(0), () => {}), null)
    assert.equal(postCloseSock.destroyed, true)

    const wssNoSrv = new WebSocketServer({ noServer: true, zeroCopyBinary: true })
    assert.equal(wssNoSrv.address(), null)
    assert.throws(() => wssNoSrv.listen(8080), /noServer/)
    const zcSock = makeMockSocket()
    wssNoSrv.handleUpgrade(req, zcSock, new Uint8Array(0), (ws) => {
      const slab = new Uint8Array(1024)
      const raw = new Uint8Array([0x82, 0x82, 1, 2, 3, 4, 1 ^ 9, 2 ^ 9])
      slab.set(raw, 16)
      let got = null
      ws.on('message', (d) => { got = d })
      zcSock.emit('data', slab.subarray(16, 16 + raw.byteLength))
      assert.equal(got.buffer, slab.buffer)
    })
    wssNoSrv.close()
  })
}
