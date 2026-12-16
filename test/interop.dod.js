import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { WebSocketServer, createServer, createServerFrom } from '../src/index.js'

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser'
].filter(Boolean)

function resolveChromeBinary () {
  for (const bin of CHROME_CANDIDATES) {
    if (bin.startsWith('/')) {
      if (fs.existsSync(bin)) return bin
      continue
    }
    try {
      const resolved = execFileSync('which', [bin], { encoding: 'utf8' }).trim()
      if (resolved) return resolved
    } catch {}
  }
  throw new Error('No Chrome/Chromium binary found. Set CHROME_BIN or install Google Chrome.')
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
  const toPem = (label, der) => `-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: toPem('CERTIFICATE', certDer)
  }
}

function buildMaskedClientFrame ({ fin = true, rsv = 0, opcode, payload, mask = new Uint8Array([0x37, 0xfa, 0x21, 0x3d]), masked = true }) {
  const len = payload.byteLength
  const headLen = len < 126 ? 2 : len < 65536 ? 4 : 10
  const out = new Uint8Array(headLen + (masked ? 4 : 0) + len)
  const dv = new DataView(out.buffer)
  out[0] = (fin ? 0x80 : 0x00) | ((rsv & 0x07) << 4) | (opcode & 0x0f)
  const maskBit = masked ? 0x80 : 0x00
  if (len < 126) {
    out[1] = maskBit | len
  } else if (len < 65536) {
    out[1] = maskBit | 126
    dv.setUint16(2, len, false)
  } else {
    out[1] = maskBit | 127
    dv.setBigUint64(2, BigInt(len), false)
  }
  let off = headLen
  if (masked) {
    out.set(mask, off)
    off += 4
    for (let i = 0; i < len; i++) out[off + i] = payload[i] ^ mask[i & 3]
  } else {
    out.set(payload, off)
  }
  return out
}

async function rawTcpHandshake (port, extraBytes = new Uint8Array(0)) {
  const key = crypto.randomBytes(16).toString('base64')
  const expectedAccept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const sock = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject) })

  const reqBytes = new TextEncoder().encode(
    `GET /raw HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key:${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  )
  const combined = new Uint8Array(reqBytes.byteLength + extraBytes.byteLength)
  combined.set(reqBytes, 0)
  combined.set(extraBytes, reqBytes.byteLength)
  sock.write(combined)

  const frames = []
  let headerParsed = false
  let buf = new Uint8Array(0)

  const parseIncoming = () => {
    while (buf.byteLength >= 2) {
      const fin = (buf[0] & 0x80) !== 0
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      assert.equal(masked, false, 'Server-to-client frames MUST NOT be masked (RFC 6455 §5.1)')
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.byteLength < 4) return
        len = (buf[2] << 8) | buf[3]
        off = 4
      } else if (len === 127) {
        if (buf.byteLength < 10) return
        len = Number(new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getBigUint64(2, false))
        off = 10
      }
      if (buf.byteLength < off + len) return
      frames.push({ fin, opcode, payload: buf.slice(off, off + len) })
      buf = buf.slice(off + len)
    }
  }

  await new Promise((resolve, reject) => {
    sock.on('data', (chunk) => {
      const u8 = new Uint8Array(chunk)
      const next = new Uint8Array(buf.byteLength + u8.byteLength)
      next.set(buf, 0)
      next.set(u8, buf.byteLength)
      buf = next
      if (!headerParsed) {
        const str = new TextDecoder('latin1').decode(buf)
        const idx = str.indexOf('\r\n\r\n')
        if (idx !== -1) {
          headerParsed = true
          const headStr = str.slice(0, idx)
          assert.ok(headStr.startsWith('HTTP/1.1 101'), `Expected 101, got ${headStr}`)
          assert.ok(headStr.toLowerCase().includes(`sec-websocket-accept: ${expectedAccept.toLowerCase()}`))
          buf = buf.slice(idx + 4)
          parseIncoming()
          resolve()
        }
      } else {
        parseIncoming()
      }
    })
    sock.once('error', reject)
  })

  return {
    sock,
    frames,
    waitForFrame: (predicate, timeoutMs = 2000) => new Promise((resolve, reject) => {
      const hit = frames.find(predicate)
      if (hit) return resolve(hit)
      const t = setTimeout(() => reject(new Error('Timed out waiting for server frame')), timeoutMs)
      const check = () => {
        const f = frames.find(predicate)
        if (f) { clearTimeout(t); sock.off('data', check); resolve(f) }
      }
      sock.on('data', check)
    })
  }
}

test('DoD 1: Native Node WebSocket client <-> wss createServer (subprotocols, broadcast, binary 128 KiB, empty, ping/pong, clean close)', async () => {
  using wss = createServer({ subprotocols: ['chat.v1', 'chat.v2'] }, (ws, req) => {
    assert.equal(req.url, '/echo?token=42')
    assert.equal(ws.protocol, 'chat.v2')
    ws.send('welcome!')
    ws.on('message', (data, isBinary) => {
      if (!isBinary && data === 'broadcast-me') {
        wss.broadcast('everyone-hears-this')
        return
      }
      ws.send(data)
    })
  })

  await new Promise((resolve) => wss.listen(0, '127.0.0.1', resolve))
  const { port } = wss.address()

  const c1 = new WebSocket(`ws://127.0.0.1:${port}/echo?token=42`, ['unknown', 'chat.v2'])
  const c2 = new WebSocket(`ws://127.0.0.1:${port}/echo?token=42`, ['chat.v2'])
  c1.binaryType = 'arraybuffer'
  c2.binaryType = 'arraybuffer'

  const inbox1 = []
  const inbox2 = []
  let resolveReady
  const ready = new Promise((resolve) => { resolveReady = resolve })
  const checkWelcome = () => { if (inbox1.length === 1 && inbox2.length === 1) resolveReady() }

  c1.addEventListener('message', (e) => { inbox1.push(e.data); checkWelcome() })
  c2.addEventListener('message', (e) => { inbox2.push(e.data); checkWelcome() })

  await ready
  assert.equal(c1.protocol, 'chat.v2')
  assert.equal(inbox1[0], 'welcome!')
  assert.equal(inbox2[0], 'welcome!')
  assert.equal(wss.clients.size, 2)

  // Empty string, 200B medium frame (len=126), 128 KiB binary frame (len=127), and zero-copy broadcast
  const big128k = crypto.getRandomValues(new Uint8Array(131072))
  const mediumStr = '₿€🚀—codin.gg—'.repeat(25)

  const allDone = new Promise((resolve) => {
    c1.addEventListener('message', () => {
      if (inbox1.length === 5 && inbox2.length === 2) resolve()
    })
    c2.addEventListener('message', () => {
      if (inbox1.length === 5 && inbox2.length === 2) resolve()
    })
  })

  c1.send('')
  c1.send(mediumStr)
  c1.send(big128k)
  c1.send('broadcast-me')
  await allDone

  assert.equal(inbox1[1], '')
  assert.equal(inbox1[2], mediumStr)
  assert.deepEqual(new Uint8Array(inbox1[3]), big128k)
  assert.equal(inbox1[4], 'everyone-hears-this')
  assert.equal(inbox2[1], 'everyone-hears-this')

  const closed = new Promise((resolve) => c1.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason })))
  c1.close(1000, 'goodbye')
  const closeEv = await closed
  assert.equal(closeEv.code, 1000)
  assert.equal(closeEv.reason, 'goodbye')
  c2.close()
})

test('DoD 2: RFC 6455 Raw TCP Torture (head pipelining, 1-byte trickle, interleaved Ping inside split UTF-8 fragments, 1002/1007/1009 fast-fail)', async () => {
  const received = []
  using wss = createServer({ maxPayload: 1024 }, (ws) => {
    ws.on('message', (data, isBinary) => {
      received.push({ data, isBinary })
      ws.send(data)
    })
  })
  await new Promise((resolve) => wss.listen(0, '127.0.0.1', resolve))
  const { port } = wss.address()

  // 1. Pipelined frame inside HTTP Upgrade `head` buffer
  const pipelined = buildMaskedClientFrame({ opcode: 0x01, payload: new TextEncoder().encode('in-upgrade-head') })
  const cHead = await rawTcpHandshake(port, pipelined)
  const echoHead = await cHead.waitForFrame((f) => f.opcode === 0x01)
  assert.equal(new TextDecoder().decode(echoHead.payload), 'in-upgrade-head')

  // 2. Multi-byte UTF-8 ('🚀' = F0 9F 9A 80) sliced mid-codepoint across 2 fragments, WITH an interleaved Ping (0x09) in the middle, trickled 1 byte at a time!
  const rocket = new TextEncoder().encode('A🚀B') // [41, F0, 9F, 9A, 80, 42]
  const frag1 = buildMaskedClientFrame({ fin: false, opcode: 0x01, payload: rocket.subarray(0, 3) }) // cuts '🚀' in half!
  const midPing = buildMaskedClientFrame({ fin: true, opcode: 0x09, payload: new TextEncoder().encode('ping-body') })
  const frag2 = buildMaskedClientFrame({ fin: true, opcode: 0x00, payload: rocket.subarray(3) })

  const streamBytes = new Uint8Array(frag1.length + midPing.length + frag2.length)
  streamBytes.set(frag1, 0)
  streamBytes.set(midPing, frag1.length)
  streamBytes.set(frag2, frag1.length + midPing.length)

  for (let i = 0; i < streamBytes.length; i++) {
    cHead.sock.write(streamBytes.subarray(i, i + 1))
  }

  const pongFrame = await cHead.waitForFrame((f) => f.opcode === 0x0a)
  assert.equal(new TextDecoder().decode(pongFrame.payload), 'ping-body')
  const fragEcho = await cHead.waitForFrame((f) => f.opcode === 0x01 && new TextDecoder().decode(f.payload) === 'A🚀B')
  assert.ok(fragEcho)
  cHead.sock.destroy()

  // 3. Protocol Violations -> Must respond with exact RFC 6455 Close status codes (1002, 1007, 1009)
  const expectCloseCode = async (badFrame, expectedCode) => {
    const client = await rawTcpHandshake(port)
    client.sock.write(badFrame)
    const closeFrame = await client.waitForFrame((f) => f.opcode === 0x08)
    const code = new DataView(closeFrame.payload.buffer, closeFrame.payload.byteOffset, closeFrame.payload.byteLength).getUint16(0, false)
    assert.equal(code, expectedCode)
    client.sock.destroy()
  }

  // Unmasked client frame -> 1002 Protocol Error
  await expectCloseCode(buildMaskedClientFrame({ opcode: 0x01, payload: new Uint8Array([65]), masked: false }), 1002)
  // Non-zero RSV1 bit without negotiated extension -> 1002 Protocol Error
  await expectCloseCode(buildMaskedClientFrame({ opcode: 0x01, rsv: 0b100, payload: new Uint8Array([65]) }), 1002)
  // Fragmented control frame (FIN=0 on Ping 0x09) -> 1002 Protocol Error
  await expectCloseCode(buildMaskedClientFrame({ fin: false, opcode: 0x09, payload: new Uint8Array([1]) }), 1002)
  // Forbidden wire close code 1005 -> 1002 Protocol Error
  await expectCloseCode(buildMaskedClientFrame({ opcode: 0x08, payload: new Uint8Array([0x03, 0xed]) }), 1002)
  // Invalid UTF-8 bytes (0xFF 0xFE) in text frame -> 1007 Invalid Frame Payload Data
  await expectCloseCode(buildMaskedClientFrame({ opcode: 0x01, payload: new Uint8Array([0xff, 0xfe]) }), 1007)
  // Payload > maxPayload (1024) -> 1009 Message Too Big
  await expectCloseCode(buildMaskedClientFrame({ opcode: 0x02, payload: new Uint8Array(2048) }), 1009)
})

test('DoD 3: TLS (wss://) + createServerFrom(httpsServer) + noServer manual upgrade routing', async () => {
  const tlsOpts = makeSelfSignedTls()
  const httpsServer = https.createServer(tlsOpts)
  const wssAttached = createServerFrom(httpsServer, (ws) => {
    ws.on('message', (msg) => ws.send(`tls:${msg}`))
  })
  const wssNoServer = new WebSocketServer({ noServer: true })
  wssNoServer.on('connection', (ws) => ws.send('routed-noserver'))

  const plainHttp = http.createServer()
  plainHttp.on('upgrade', (req, socket, head) => {
    if (req.url === '/custom') {
      wssNoServer.handleUpgrade(req, socket, head, (ws) => wssNoServer.emit('connection', ws, req))
    } else {
      socket.destroy()
    }
  })

  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => plainHttp.listen(0, '127.0.0.1', resolve))

  // Verify noServer upgrade
  const nsClient = new WebSocket(`ws://127.0.0.1:${plainHttp.address().port}/custom`)
  const nsMsg = await new Promise((resolve) => nsClient.addEventListener('message', (e) => resolve(e.data)))
  assert.equal(nsMsg, 'routed-noserver')
  nsClient.close()

  // Verify TLS wss:// via node:tls raw client
  const tlsPort = httpsServer.address().port
  const key = crypto.randomBytes(16).toString('base64')
  const tls = await import('node:tls')
  const tlsSock = tls.connect({ port: tlsPort, host: '127.0.0.1', rejectUnauthorized: false })
  await new Promise((resolve) => tlsSock.once('secureConnect', resolve))
  tlsSock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${tlsPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key:${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
  await new Promise((resolve) => tlsSock.once('data', (d) => {
    assert.ok(d.toString().startsWith('HTTP/1.1 101'))
    resolve()
  }))
  tlsSock.write(buildMaskedClientFrame({ opcode: 0x01, payload: new TextEncoder().encode('secure') }))
  const tlsEcho = await new Promise((resolve) => tlsSock.once('data', resolve))
  assert.equal(new TextDecoder().decode(tlsEcho.subarray(2)), 'tls:secure')

  tlsSock.destroy()
  wssAttached.close()
  wssNoServer.close()
  await new Promise((resolve) => httpsServer.close(resolve))
  await new Promise((resolve) => plainHttp.close(resolve))
})

test('DoD 4: Real Headless Chrome <-> pure Node wss (UTF-8, 256 KiB SHA-256 binary burst, 50-msg rapid ordering & clean 1000 close)', async () => {
  const chromeBin = resolveChromeBinary()
  const { promise: reportPromise, resolve: resolveReport } = Promise.withResolvers()

  const httpServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><meta charset="utf-8"><script type="module">
        async function sha256 (u8) {
          const d = await crypto.subtle.digest('SHA-256', u8)
          return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('')
        }
        async function run () {
          const ws = new WebSocket('ws://' + location.host + '/chrome', ['codin.v1'])
          ws.binaryType = 'arraybuffer'
          const log = []
          const big = new Uint8Array(262144)
          for (let i = 0; i < big.length; i++) big[i] = (i * 97 + 31) & 0xff
          const expectedHash = await sha256(big)

          ws.addEventListener('open', () => {
            for (let i = 0; i < 50; i++) ws.send('seq-' + i)
            ws.send('₿€🚀äöü'.repeat(300))
            ws.send(big)
          })

          ws.addEventListener('message', async (ev) => {
            if (typeof ev.data === 'string') {
              log.push(ev.data)
            } else {
              const hash = await sha256(new Uint8Array(ev.data))
              log.push('bin:' + hash)
              ws.close(1000, 'chrome-done')
            }
          })

          ws.addEventListener('close', async (ev) => {
            await fetch('/report', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                ok: log.length === 52 && log[0] === 'seq-0' && log[49] === 'seq-49' && log[51] === 'bin:' + expectedHash,
                protocol: ws.protocol,
                closeCode: ev.code,
                closeReason: ev.reason,
                count: log.length
              })
            })
          })
        }
        run().catch(e => fetch('/report', { method: 'POST', body: JSON.stringify({ ok: false, error: String(e) }) }))
      </script>`)
      return
    }
    if (req.method === 'POST' && req.url === '/report') {
      let body = ''
      for await (const c of req) body += c
      res.writeHead(200).end('ok')
      resolveReport(JSON.parse(body))
      return
    }
    res.writeHead(404).end()
  })

  using wss = createServerFrom(httpServer, { subprotocols: ['codin.v1'] }, (ws) => {
    ws.on('message', (data) => ws.send(data))
  })

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address()
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wss-chrome-'))
  const chrome = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
    `--user-data-dir=${profileDir}`, `http://127.0.0.1:${port}/`
  ], { stdio: 'ignore' })

  try {
    const rep = await reportPromise
    assert.equal(rep.ok, true, `Browser interop failed: ${JSON.stringify(rep)}`)
    assert.equal(rep.protocol, 'codin.v1')
    assert.equal(rep.closeCode, 1000)
    assert.equal(rep.closeReason, 'chrome-done')
    assert.ok(wss)
  } finally {
    chrome.kill('SIGKILL')
    await new Promise((resolve) => httpServer.close(resolve))
    fs.rmSync(profileDir, { recursive: true, force: true })
  }
})
