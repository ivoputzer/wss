import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { WebSocketServer as NpmWsServer } from 'ws'
import { createServer as createWssServer } from '../src/index.js'

const wsPkgUrl = new URL('../node_modules/ws/package.json', import.meta.url)
const wsPkg = JSON.parse(fs.readFileSync(wsPkgUrl, 'utf8'))

function buildMaskedFrame (opcode, payload) {
  const mask = new Uint8Array([0x37, 0xfa, 0x21, 0x3d])
  const len = payload.byteLength
  const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10
  const out = new Uint8Array(hdrLen + 4 + len)
  const dv = new DataView(out.buffer)
  out[0] = 0x80 | opcode
  if (len < 126) {
    out[1] = 0x80 | len
  } else if (len < 65536) {
    out[1] = 0x80 | 126
    dv.setUint16(2, len, false)
  } else {
    out[1] = 0x80 | 127
    dv.setBigUint64(2, BigInt(len), false)
  }
  out.set(mask, hdrLen)
  const base = hdrLen + 4
  for (let i = 0; i < len; i++) {
    out[base + i] = payload[i] ^ mask[i & 3]
  }
  return out
}

async function openRawClient (port) {
  const sock = net.connect(port, '127.0.0.1')
  sock.setNoDelay(true)
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve)
    sock.once('error', reject)
  })
  const key = crypto.randomBytes(16).toString('base64')
  sock.write(
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
    `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  )
  const leftover = await new Promise((resolve, reject) => {
    let acc = new Uint8Array(0)
    const onData = (chunk) => {
      const u8 = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      const next = new Uint8Array(acc.byteLength + u8.byteLength)
      next.set(acc, 0)
      next.set(u8, acc.byteLength)
      acc = next
      const str = new TextDecoder('latin1').decode(acc)
      const idx = str.indexOf('\r\n\r\n')
      if (idx !== -1) {
        sock.off('data', onData)
        resolve(acc.subarray(idx + 4))
      }
    }
    sock.on('data', onData)
    sock.once('error', reject)
  })
  return { sock, leftover }
}

async function startServer (engine, mode) {
  if (engine === 'wss') {
    const server = createWssServer({ maxPayload: 10485760 }, (ws) => {
      if (mode === 'echo') {
        ws.on('message', (data) => ws.send(data))
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return {
      port: server.address().port,
      clients: () => server.clients.size,
      broadcast: (payload) => server.broadcast(payload),
      close: () => new Promise((resolve) => server.close(resolve))
    }
  }

  const server = new NpmWsServer({
    host: '127.0.0.1',
    port: 0,
    maxPayload: 10485760,
    perMessageDeflate: false
  })
  await new Promise((resolve) => server.once('listening', resolve))
  if (mode === 'echo') {
    server.on('connection', (ws) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.send(data)
        } else {
          ws.send(data.toString('utf8'))
        }
      })
    })
  }

  return {
    port: server.address().port,
    clients: () => server.clients.size,
    broadcast: (payload) => {
      for (const client of server.clients) {
        if (client.readyState === 1) client.send(payload)
      }
    },
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

async function measureEcho (engine, { opcode, payloadBytes, totalFrames }) {
  const srv = await startServer(engine, 'echo')
  const singleFrame = buildMaskedFrame(opcode, payloadBytes)
  const payloadSize = payloadBytes.byteLength
  const serverFrameLen = (payloadSize < 126 ? 2 : payloadSize < 65536 ? 4 : 10) + payloadSize
  const expectedEchoBytes = totalFrames * serverFrameLen

  const batchCount = payloadSize <= 4096 ? 64 : 8
  const batchBuf = new Uint8Array(singleFrame.byteLength * batchCount)
  for (let i = 0; i < batchCount; i++) {
    batchBuf.set(singleFrame, i * singleFrame.byteLength)
  }

  const { sock, leftover } = await openRawClient(srv.port)
  const { promise: done, resolve } = Promise.withResolvers()

  let receivedBytes = leftover.byteLength
  sock.on('data', (chunk) => {
    receivedBytes += chunk.byteLength
    if (receivedBytes >= expectedEchoBytes) resolve()
  })

  let sentFrames = 0
  const pump = () => {
    while (sentFrames < totalFrames) {
      const rem = totalFrames - sentFrames
      const ok = rem >= batchCount
        ? sock.write(batchBuf)
        : sock.write(singleFrame)
      sentFrames += rem >= batchCount ? batchCount : 1
      if (!ok) {
        sock.once('drain', pump)
        return
      }
    }
  }

  const t0 = performance.now()
  pump()
  await done
  const elapsedSec = (performance.now() - t0) / 1000

  sock.destroy()
  await srv.close()

  return {
    ms: elapsedSec * 1000,
    msgsPerSec: totalFrames / elapsedSec,
    mbPerSec: (totalFrames * payloadSize) / (1024 * 1024) / elapsedSec
  }
}

async function measureBroadcast (engine, { clientCount, broadcasts, payload, payloadSize }) {
  const srv = await startServer(engine, 'broadcast')
  const serverFrameLen = (payloadSize < 126 ? 2 : 4) + payloadSize
  const expectedPerClient = broadcasts * serverFrameLen

  const clients = await Promise.all(
    Array.from({ length: clientCount }, () => openRawClient(srv.port))
  )
  while (srv.clients() < clientCount) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }

  const allReceived = Promise.all(
    clients.map(({ sock, leftover }) => new Promise((resolve) => {
      let bytes = leftover.byteLength
      if (bytes >= expectedPerClient) return resolve()
      sock.on('data', (chunk) => {
        bytes += chunk.byteLength
        if (bytes >= expectedPerClient) resolve()
      })
    }))
  )

  const t0 = performance.now()
  for (let i = 0; i < broadcasts; i++) {
    srv.broadcast(payload)
    if ((i & 127) === 127) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  await allReceived
  const elapsedSec = (performance.now() - t0) / 1000

  for (const { sock } of clients) sock.destroy()
  await srv.close()

  const totalDeliveries = clientCount * broadcasts
  return {
    ms: elapsedSec * 1000,
    msgsPerSec: totalDeliveries / elapsedSec,
    mbPerSec: (totalDeliveries * payloadSize) / (1024 * 1024) / elapsedSec
  }
}

function median (arr) {
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const text64 = new TextEncoder().encode(
  'codin.gg-wss-v4-benchmark-utf8-payload-🚀-0123456789-abcdefghijk'.slice(0, 62)
)
const text256Str = '₿€🚀—codin.gg—zero-copy-preframed-broadcast! '.repeat(5).slice(0, 220)
const text256Bytes = new TextEncoder().encode(text256Str)

const suites = [
  {
    name: 'Echo 64 B (Binary)',
    run: (eng) => measureEcho(eng, {
      opcode: 0x02,
      payloadBytes: new Uint8Array(64).fill(0x61),
      totalFrames: 100_000
    })
  },
  {
    name: 'Echo ~64 B (UTF-8 String)',
    run: (eng) => measureEcho(eng, {
      opcode: 0x01,
      payloadBytes: text64,
      totalFrames: 100_000
    })
  },
  {
    name: 'Echo 4 KiB (Binary)',
    run: (eng) => measureEcho(eng, {
      opcode: 0x02,
      payloadBytes: new Uint8Array(4096).fill(0x62),
      totalFrames: 100_000
    })
  },
  {
    name: 'Echo 64 KiB (Binary)',
    run: (eng) => measureEcho(eng, {
      opcode: 0x02,
      payloadBytes: new Uint8Array(65536).fill(0x63),
      totalFrames: 50_000
    })
  },
  {
    name: 'Broadcast 1->200 (UTF-8)',
    run: (eng) => measureBroadcast(eng, {
      clientCount: 200,
      broadcasts: 2000,
      payload: text256Str,
      payloadSize: text256Bytes.byteLength
    })
  },
  {
    name: 'Broadcast 1->200 (Binary)',
    run: (eng) => measureBroadcast(eng, {
      clientCount: 200,
      broadcasts: 2000,
      payload: new Uint8Array(256).fill(0x7a),
      payloadSize: 256
    })
  }
]

const rounds = Number(process.env.BENCH_ROUNDS || 3)

console.log(`\nHead-to-Head Benchmark: wss v4.0.0 vs npm ws v${wsPkg.version}`)
console.log(
  `Runtime: Node ${process.version} (${process.platform}-${process.arch}), ` +
  `pure JS (0 C++ addons), median of ${rounds} interleaved round(s)\n`
)

const rows = []
for (const s of suites) {
  await s.run('wss')
  await s.run('ws')

  const wssRuns = []
  const wsRuns = []
  for (let r = 0; r < rounds; r++) {
    if ((r & 1) === 0) {
      wssRuns.push(await s.run('wss'))
      wsRuns.push(await s.run('ws'))
    } else {
      wsRuns.push(await s.run('ws'))
      wssRuns.push(await s.run('wss'))
    }
  }

  const wssMed = median(wssRuns.map((x) => x.msgsPerSec))
  const wsMed = median(wsRuns.map((x) => x.msgsPerSec))
  const wssMb = median(wssRuns.map((x) => x.mbPerSec))
  const wsMb = median(wsRuns.map((x) => x.mbPerSec))

  rows.push({
    name: s.name,
    wssMsgs: Math.round(wssMed),
    wsMsgs: Math.round(wsMed),
    wssMb: wssMb.toFixed(1),
    wsMb: wsMb.toFixed(1),
    ratio: wssMed / wsMed
  })
}

const pad = (v, n) => String(v).padStart(n)
console.log(
  `${'Workload'.padEnd(27)} | ${pad('wss (msgs/s)', 13)} | ${pad('ws (msgs/s)', 13)} | ` +
  `${pad('wss MB/s', 9)} | ${pad('ws MB/s', 9)} | ${pad('Speedup', 9)}`
)
console.log('-'.repeat(96))
for (const r of rows) {
  console.log(
    `${r.name.padEnd(27)} | ${pad(r.wssMsgs.toLocaleString('en-US'), 13)} | ` +
    `${pad(r.wsMsgs.toLocaleString('en-US'), 13)} | ` +
    `${pad(r.wssMb, 9)} | ${pad(r.wsMb, 9)} | ${pad(`${r.ratio.toFixed(2)}x`, 9)}`
  )
}
console.log('')
